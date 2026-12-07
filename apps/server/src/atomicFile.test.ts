import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs, { utimesSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { commitFileAtomic, drainDurableWork, durableWork, preserveCorruptFile, sweepTemporaryFiles, writeFileAtomic, writeScratchFile } from './atomicFile.js';
import { ClaimsService } from './claimsService.js';

const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);

test('atomic writes create private files, replace existing ones, and leave no temporary file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-atomic-'));
  try {
    const path = join(dir, 'nested', 'state.json');
    writeFileAtomic(path, '{"a":1}');
    assert.equal(readFileSync(path, 'utf8'), '{"a":1}');
    if (process.platform !== 'win32') {
      assert.equal(modeOf(path), '600');
      assert.equal(modeOf(join(dir, 'nested')), '700');
    }

    chmodSync(path, 0o644);
    writeFileAtomic(path, '{"a":2}');
    assert.equal(readFileSync(path, 'utf8'), '{"a":2}');
    if (process.platform !== 'win32') assert.equal(modeOf(path), '600', 'a replaced file is private again');
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['state.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed atomic write keeps the previous contents and removes its temporary file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-atomic-'));
  try {
    const path = join(dir, 'state');
    writeFileSync(path, 'old');
    // Fail the replacement of this same file after its temporary file is written.
    t.mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => writeFileAtomic(path, 'new'), /injected rename failure/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(path, 'utf8'), 'old');
    assert.deepEqual(readdirSync(dir), ['state']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scratch file is private, new and complete, and is written without waiting for the disk', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-scratch-'));
  try {
    const path = join(dir, 'catalog.json');
    // A flush here would stop every other request for as long as the disk takes.
    t.mock.method(fs, 'fsyncSync', () => { throw new Error('a scratch file must not be flushed'); });
    syncBuiltinESMExports();
    try {
      writeScratchFile(path, '{"a":1}');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(path, 'utf8'), '{"a":1}');
    if (process.platform !== 'win32') assert.equal(modeOf(path), '600');
    assert.throws(() => writeScratchFile(path, 'other'), /EEXIST/, 'an existing file is never reused');
    assert.equal(readFileSync(path, 'utf8'), '{"a":1}');
    assert.deepEqual(readdirSync(dir), ['catalog.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scratch file that could not be written is not left behind half written', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-scratch-'));
  try {
    t.mock.method(fs, 'writeFileSync', () => {
      throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' });
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => writeScratchFile(join(dir, 'catalog.json'), '{"a":1}'), /injected write failure/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt file is moved aside under a timestamped name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-atomic-'));
  try {
    const path = join(dir, 'state.json');
    writeFileSync(path, '{torn');
    const preserved = preserveCorruptFile(path, new Date('2026-01-02T03:04:05.678Z'));
    assert.equal(preserved, `${path}.corrupt-2026-01-02T03-04-05-678Z`);
    assert.equal(existsSync(path), false);
    assert.equal(readFileSync(preserved!, 'utf8'), '{torn');
    assert.equal(preserveCorruptFile(path), null, 'a missing file reports that nothing was moved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('commits to one file land in call order even when an earlier flush is slower', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-atomic-'));
  try {
    const path = join(dir, 'state.json');
    const probe = await fs.promises.open(join(dir, 'probe'), 'w');
    const handle = Object.getPrototypeOf(probe) as FileHandle; await probe.close();
    const sync = handle.sync;
    // The first flush is the slowest: unordered writers would let it rename last.
    let flushes = 0;
    t.mock.method(handle, 'sync', async function (this: FileHandle) {
      if ((await this.stat()).isFile()) await delay(Math.max(0, 60 - 20 * flushes++));
      return sync.call(this);
    });
    const settled: number[] = [];
    const writes = [1, 2, 3].map(value => commitFileAtomic(path, `{"a":${value}}`).then(() => {
      settled.push(value);
      assert.equal(readFileSync(path, 'utf8'), `{"a":${value}}`, 'each commit is the newest state when it settles');
    }));
    await Promise.all(writes);
    assert.equal(readFileSync(path, 'utf8'), '{"a":3}');
    assert.deepEqual(settled, [1, 2, 3]);
    assert.deepEqual(readdirSync(dir).sort(), ['probe', 'state.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the startup sweep removes only old temporary files with the given prefix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-sweep-'));
  try {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const name of ['state.json.1.abc.tmp', 'other.json.1.abc.tmp', 'state.json']) { writeFileSync(join(dir, name), '{}'); utimesSync(join(dir, name), old, old); }
    writeFileSync(join(dir, 'state.json.2.def.tmp'), '{}');
    sweepTemporaryFiles(dir, 'state.json.');
    assert.deepEqual(readdirSync(dir).sort(), ['other.json.1.abc.tmp', 'state.json', 'state.json.2.def.tmp']);
    sweepTemporaryFiles(join(dir, 'missing'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Draining closes this module to new work for the rest of the process, so this test runs last.
test('a shutdown drain finishes every queued state change, refuses new ones, and is bounded', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-atomic-'));
  try {
    const probe = await fs.promises.open(join(dir, 'probe'), 'w');
    const handle = Object.getPrototypeOf(probe) as FileHandle; await probe.close();
    const sync = handle.sync; let stuck = false; let unstick!: () => void;
    const unstuck = new Promise<void>(resolve => { unstick = resolve; });
    t.mock.method(handle, 'sync', async function (this: FileHandle) {
      if ((await this.stat()).isFile()) await (stuck ? unstuck : delay(50));
      return sync.call(this);
    });
    // Three mutations queued behind slow flushes: only the first has reached its commit.
    const path = join(dir, 'claims.json');
    const claims = new ClaimsService(path);
    const acquired = ['#1', '#2', '#3'].map(work => claims.acquire('node-a', 'gah', work));
    assert.equal(await drainDurableWork(5000), true);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).leases.map((lease: { work_id: string }) => lease.work_id), ['#1', '#2', '#3']);
    await Promise.all(acquired);
    await assert.rejects(claims.acquire('node-a', 'gah', '#4'), /accepts no new state changes/);
    await assert.rejects(durableWork(async () => undefined), /accepts no new state changes/);

    // A commit already accepted still runs, and a stalled disk cannot hold the stop past its limit.
    stuck = true;
    const pending = commitFileAtomic(join(dir, 'late.json'), '{}');
    const started = performance.now();
    assert.equal(await drainDurableWork(100), false);
    assert.ok(performance.now() - started < 1000);
    unstick(); await pending;
    assert.equal(readFileSync(join(dir, 'late.json'), 'utf8'), '{}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
