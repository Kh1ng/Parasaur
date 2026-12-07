// Issue #882: central claim arbitration. Pure unit tests against
// ClaimsService directly (no HTTP) -- see claims.test.ts for the route +
// authorization layer on top of this.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ClaimsService, ClaimConflictError } from './claimsService.js';

function tempClaimsPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'gah-claims-test-')), 'claims-config.json');
}

test('a fresh claim is granted and reports the claiming node', async () => {
  const service = new ClaimsService(tempClaimsPath());
  const lease = await service.acquire('node-a', 'gah', 'ticket-1');
  assert.equal(lease.node_id, 'node-a');
  assert.equal(lease.profile, 'gah');
  assert.equal(lease.work_id, 'ticket-1');
  assert.ok(Date.parse(lease.expires_at) > Date.now());
});

test('a second node cannot acquire a claim already held by another node', async () => {
  const service = new ClaimsService(tempClaimsPath());
  await service.acquire('node-a', 'gah', 'ticket-1');
  await assert.rejects(async () => service.acquire('node-b', 'gah', 'ticket-1'), ClaimConflictError);
});

test('the same node re-acquiring its own claim is idempotent, not a conflict', async () => {
  const service = new ClaimsService(tempClaimsPath());
  const first = await service.acquire('node-a', 'gah', 'ticket-1');
  const second = await service.acquire('node-a', 'gah', 'ticket-1');
  assert.equal(second.node_id, 'node-a');
  assert.equal(second.claimed_at, first.claimed_at, 'claimed_at must not reset on idempotent re-acquire');
});

test('different profiles with the same work_id do not collide', async () => {
  const service = new ClaimsService(tempClaimsPath());
  await service.acquire('node-a', 'gah', 'ticket-1');
  // Must not throw -- distinct (profile, work_id) key.
  const lease = await service.acquire('node-b', 'sportsball', 'ticket-1');
  assert.equal(lease.node_id, 'node-b');
});

test('renew extends expiry and requires holding the claim', async () => {
  const service = new ClaimsService(tempClaimsPath());
  const acquired = await service.acquire('node-a', 'gah', 'ticket-1', 60);
  const renewed = await service.renew('node-a', 'gah', 'ticket-1', 120);
  assert.ok(Date.parse(renewed.expires_at) >= Date.parse(acquired.expires_at));
  await assert.rejects(async () => service.renew('node-b', 'gah', 'ticket-1'), ClaimConflictError, 'a node that never held the claim cannot renew it');
});

test('renewing a nonexistent claim is a conflict, not a silent success', async () => {
  const service = new ClaimsService(tempClaimsPath());
  await assert.rejects(async () => service.renew('node-a', 'gah', 'never-claimed'), ClaimConflictError);
});

test('release is idempotent and a no-op for a claim you never held', async () => {
  const service = new ClaimsService(tempClaimsPath());
  await service.acquire('node-a', 'gah', 'ticket-1');
  await service.release('node-b', 'gah', 'ticket-1'); // no-op, must not throw or steal
  assert.equal(service.getLease('gah', 'ticket-1')?.node_id, 'node-a');
  await service.release('node-a', 'gah', 'ticket-1');
  assert.equal(service.getLease('gah', 'ticket-1'), undefined);
  await service.release('node-a', 'gah', 'ticket-1'); // already gone, still must not throw
});

test('an expired claim is treated as available for a different node', async () => {
  // The server clamps lease_seconds to a minimum, so a real acquire can't
  // produce an already-expired lease -- simulate the clock instead by
  // rewriting the persisted file's expires_at into the past directly.
  const path = tempClaimsPath();
  const service = new ClaimsService(path);
  await service.acquire('node-a', 'gah', 'ticket-1', 60);

  const data = JSON.parse(readFileSync(path, 'utf8'));
  data.leases[0].expires_at = new Date(Date.now() - 1000).toISOString();
  writeFileSync(path, JSON.stringify(data));

  const reloaded = new ClaimsService(path);
  const lease = await reloaded.acquire('node-b', 'gah', 'ticket-1');
  assert.equal(lease.node_id, 'node-b', 'an expired lease must not block a new acquire');
});

test('claims persist across ClaimsService instances backed by the same file', async () => {
  const path = tempClaimsPath();
  const first = new ClaimsService(path);
  await first.acquire('node-a', 'gah', 'ticket-1');

  const second = new ClaimsService(path);
  assert.equal(second.getLease('gah', 'ticket-1')?.node_id, 'node-a');
});

test('a corrupt claims store fails loudly and is never overwritten', async () => {
  const path = tempClaimsPath();
  const corrupt = '{not json';
  writeFileSync(path, corrupt);

  assert.throws(
    () => new ClaimsService(path),
    (error: unknown) => error instanceof Error
      && error.message.includes(`Failed to load claims config ${path}`)
      && error.message.includes('JSON')
  );
  assert.equal(readFileSync(path, 'utf8'), corrupt);
});

test('claims use atomic owner-only replacement', { skip: process.platform === 'win32' }, async () => {
  const path = tempClaimsPath();
  const service = new ClaimsService(path);
  await service.acquire('node-a', 'gah', 'ticket-1');
  const oldContents = readFileSync(path, 'utf8');
  const oldFile = openSync(path, 'r');
  try {
    await service.acquire('node-a', 'gah', 'ticket-2');
    assert.equal(readFileSync(oldFile, 'utf8'), oldContents, 'an open descriptor keeps the pre-rename file');
  } finally {
    closeSync(oldFile);
  }

  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored.leases.length, 2);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(path, '..')).filter(name => name.includes('.tmp-')), []);
});

test('independent writers are explicitly last-write-wins and leave valid JSON', async () => {
  const path = tempClaimsPath();
  const first = new ClaimsService(path);
  await first.acquire('node-a', 'gah', 'ticket-1');

  // The second writer loads the state holding ticket-1, then the first
  // writer records ticket-3 before the second writer saves. The second
  // writer's whole-file replacement clobbers ticket-3: last write wins,
  // and the store stays valid JSON either way.
  const second = new ClaimsService(path);
  await first.acquire('node-a', 'gah', 'ticket-3');
  await second.acquire('node-b', 'gah', 'ticket-2');

  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(
    stored.leases.map((lease: { work_id: string }) => lease.work_id),
    ['ticket-1', 'ticket-2']
  );
  assert.equal(new ClaimsService(path).getLease('gah', 'ticket-2')?.node_id, 'node-b');
});

test('two nodes acquiring the same work while a commit is in flight get exactly one lease', async () => {
  const service = new ClaimsService(tempClaimsPath());
  const results = await Promise.allSettled([service.acquire('node-a', 'gah', 'ticket-1'), service.acquire('node-b', 'gah', 'ticket-1')]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.ok((results[1] as PromiseRejectedResult).reason instanceof ClaimConflictError);
  assert.equal(service.getLease('gah', 'ticket-1')?.node_id, 'node-a');
});
