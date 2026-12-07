/**
 * Replacement and recovery rules for small server state files. A reader sees
 * either the previous contents or the new contents, never a torn write.
 */

import { closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

/**
 * Write `data` to a new temporary file beside `path`, flush it, then rename it
 * over `path`. The file gets `mode` (private by default) whatever the umask is.
 * With required directory sync, a post-rename error has an uncertain commit
 * outcome: callers must not assume that the previous contents remain.
 */
export function writeFileAtomic(path: string, data: string, mode = 0o600, requireDirectorySync = false): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const file = openSync(temporary, 'wx', mode);
    try {
      fchmodSync(file, mode);
      writeFileSync(file, data);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncDirectory(directory, requireDirectorySync);
}

const commits = new Map<string, Promise<void>>();
const work = new Set<Promise<unknown>>();
let draining = false;

function track<T>(promise: Promise<T>): Promise<T> {
  work.add(promise);
  void promise.finally(() => work.delete(promise)).catch(() => undefined);
  return promise;
}

/**
 * The same replacement as `writeFileAtomic`, with the disk waits off the event
 * loop: a slow disk delays only the caller that needs this commit. Commits to
 * one path run in call order, so a later state is never overwritten by an
 * earlier one. The promise settles once this write is durable (or failed);
 * callers must await it before acting on the state it records.
 */
export function commitFileAtomic(path: string, data: string, mode = 0o600, requireDirectorySync = false): Promise<void> {
  const key = resolve(path);
  const current = (commits.get(key) ?? Promise.resolve()).catch(() => undefined)
    .then(() => replaceFile(key, data, mode, requireDirectorySync));
  commits.set(key, current);
  void current.finally(() => { if (commits.get(key) === current) commits.delete(key); }).catch(() => undefined);
  return track(current);
}

/**
 * Run work that writes durable state and that a shutdown drain must wait for,
 * such as a queued claims mutation that has not reached its commit yet. Once a
 * drain has started, new work is refused; `continuing` admits work that only
 * records the outcome of work accepted earlier.
 */
export function durableWork<T>(operation: () => Promise<T>, continuing = false): Promise<T> {
  if (draining && !continuing) return Promise.reject(new Error('The server is stopping; it accepts no new state changes'));
  return track(operation());
}

/**
 * Refuse new durable work, then wait for all admitted work and every queued
 * commit, for at most `limitMs`. Resolves false if the limit came first: work
 * still running then had not been acknowledged to anyone, but a replacement
 * may be left as a temporary file.
 */
export async function drainDurableWork(limitMs: number): Promise<boolean> {
  draining = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drained = (async () => { while (work.size) await Promise.allSettled([...work]); return true; })();
  try { return await Promise.race([drained, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), limitMs); })]); }
  finally { clearTimeout(timer); }
}

async function replaceFile(path: string, data: string, mode: number, requireDirectorySync: boolean): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const file = await open(temporary, 'wx', mode);
    try {
      await file.chmod(mode);
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await flushDirectory(directory, requireDirectorySync);
}

/** Persist renames and unlinks in `directory` without blocking the event loop. */
export async function flushDirectory(directory: string, required: boolean): Promise<void> {
  let folder;
  try {
    folder = await open(directory, 'r');
  } catch (error) {
    if (required) throw error;
    return;
  }
  try {
    await folder.sync();
  } catch (error) {
    if (required) throw error;
    // Not supported for directories on this platform.
  } finally {
    await folder.close();
  }
}

/**
 * Write a private file that is handed to one child process and then deleted.
 * It is new (never an existing file or link), private whatever the umask is,
 * and complete when this returns. Nothing is flushed to disk: a crash loses
 * only a file nobody will read again, while each flush stops the whole server
 * for as long as the disk takes to commit.
 */
export function writeScratchFile(path: string, data: string, mode = 0o600): void {
  const file = openSync(path, 'wx', mode);
  let complete = false;
  try {
    fchmodSync(file, mode);
    writeFileSync(file, data);
    complete = true;
  } finally {
    closeSync(file);
    // A partial file must not be mistaken for the whole one.
    if (!complete) try { rmSync(path, { force: true }); } catch { /* The write error is the one to report. */ }
  }
}

/** Persist the rename itself. Some platforms cannot open a directory; the rename already happened. */
function syncDirectory(directory: string, required: boolean): void {
  let folder: number;
  try {
    folder = openSync(directory, 'r');
  } catch (error) {
    if (required) throw error;
    return;
  }
  try {
    fsyncSync(folder);
  } catch (error) {
    if (required) throw error;
    // Not supported for directories on this platform.
  } finally {
    closeSync(folder);
  }
}

/**
 * Remove temporary files that a stop left behind: names in `directory` that
 * start with `prefix` and end in `.tmp`, older than an hour (a live write
 * finishes in seconds). For startup; it never throws.
 */
export function sweepTemporaryFiles(directory: string, prefix = ''): void {
  let names: string[];
  try { names = readdirSync(directory); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    try {
      const path = join(directory, name);
      if (Date.now() - statSync(path).mtimeMs > 60 * 60 * 1000) rmSync(path, { force: true });
    } catch { /* Try the next file. */ }
  }
}

/**
 * Move an unreadable state file aside for inspection. Returns the new path, or
 * null when the file could not be moved and is still at `path`.
 */
export function preserveCorruptFile(path: string, now = new Date()): string | null {
  const preserved = `${path}.corrupt-${now.toISOString().replace(/[:.]/g, '-')}`;
  try {
    renameSync(path, preserved);
    return preserved;
  } catch {
    return null;
  }
}
