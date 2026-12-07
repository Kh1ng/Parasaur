import assert from 'node:assert/strict';
import { createServer as httpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ScheduledChatTask } from '@git-agent-harness/contracts';
import { nextScheduledRun, ScheduledChatTasks, type ScheduledChatRunner } from './scheduledChatTasks.js';
import { createServer } from './server.js';
import { DeviceAccess, DEVICE_COOKIE } from './deviceAccess.js';
import { FIXTURE_GAH_BINARY } from './fixtureGahHarness.js';
import { resetCachedCoordinatorIdentity } from './coordinatorIdentity.js';

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const at = (text: string) => Date.parse(text);

function fixture(start = '2026-12-07T12:00:00Z') {
  const directory = mkdtempSync(join(tmpdir(), 'gah-scheduled-chat-'));
  const path = join(directory, 'tasks.json');
  let clock = at(start);
  const calls: ScheduledChatTask[] = [];
  const pending: Array<(result: { cancelled: boolean }) => void> = [];
  const run: ScheduledChatRunner = (task, onSession) => {
    calls.push(task);
    onSession(`chat-${calls.length}`);
    return new Promise(resolve => pending.push(resolve));
  };
  const open = () => new ScheduledChatTasks(run, { now: () => clock, path });
  return {
    directory, calls, pending, open,
    advance: (ms: number) => { clock += ms; },
    cleanup: () => rmSync(directory, { recursive: true, force: true })
  };
}

const hourly = { name: 'Triage', prompt: 'Summarise new issues.', profile: 'parasaur', backend: 'claude', model: null, nodeId: null,
  schedule: { kind: 'interval', every: 1, unit: 'hours' }, target: { kind: 'new' }, enabled: true };

test('daily runs keep their local time across both DST changes', () => {
  const daily = { kind: 'daily' as const, time: '09:00', timeZone: 'America/New_York' };
  assert.equal(iso(nextScheduledRun(daily, at('2026-03-07T15:00:00Z'))), '2026-03-08T13:00:00.000Z'); // EDT
  assert.equal(iso(nextScheduledRun(daily, at('2026-10-31T14:00:00Z'))), '2026-11-01T14:00:00.000Z'); // EST
  // 02:30 does not exist on the spring-forward day: it runs at 03:30 EDT.
  assert.equal(iso(nextScheduledRun({ ...daily, time: '02:30' }, at('2026-03-08T05:00:00Z'))), '2026-03-08T07:30:00.000Z');
  // 01:30 happens twice on the fall-back day: only the first runs, then the next day.
  const repeated = { ...daily, time: '01:30' };
  assert.equal(iso(nextScheduledRun(repeated, at('2026-11-01T04:00:00Z'))), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(nextScheduledRun(repeated, at('2026-11-01T05:30:00Z'))), '2026-11-02T06:30:00.000Z');
  // East of UTC the first occurrence still wins.
  assert.equal(iso(nextScheduledRun({ kind: 'daily', time: '01:30', timeZone: 'Europe/London' }, at('2026-10-24T23:00:00Z'))), '2026-10-25T00:30:00.000Z');
  assert.equal(iso(nextScheduledRun({ kind: 'weekly', time: '08:15', timeZone: 'Asia/Tokyo', weekday: 1 }, at('2026-12-07T12:00:00Z'))), '2026-12-13T23:15:00.000Z');
  assert.equal(nextScheduledRun({ kind: 'once', at: '2026-12-07T11:00:00Z' }, at('2026-12-07T12:00:00Z')), null);
});

test('a task survives restart and a long downtime fires it once, not once per missed hour', async () => {
  const f = fixture();
  try {
    const created = f.open().create(hourly);
    assert.equal(created.nextRunAt, '2026-12-07T13:00:00.000Z');
    f.advance(5 * 3_600_000);
    const restarted = f.open();
    assert.deepEqual(restarted.list().map(task => task.id), [created.id]);
    const started = restarted.tick();
    assert.equal(started.length, 1);
    assert.equal(restarted.tick().length, 0);
    assert.equal(restarted.list()[0].nextRunAt, '2026-12-07T18:00:00.000Z');
    f.pending[0]({ cancelled: false });
    await Promise.all(started);
    const [run] = f.open().list()[0].runs;
    assert.deepEqual([run.outcome, run.sessionId], ['succeeded', 'chat-1']);
  } finally { f.cleanup(); }
});

test('a due run that would overlap the previous one is skipped and recorded', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = tasks.create(hourly);
    f.advance(3_600_000);
    const [first] = tasks.tick();
    f.advance(3_600_000);
    assert.equal(tasks.tick().length, 0);
    assert.throws(() => tasks.runNow(id), { code: 'scheduled_task_running' });
    assert.equal(f.calls.length, 1);
    assert.deepEqual(tasks.list()[0].runs.map(run => run.outcome), ['skipped', 'skipped', 'running']);
    f.pending[0]({ cancelled: true });
    await first;
    assert.equal(tasks.list()[0].runs[2].outcome, 'cancelled');
    // A run still open when the server stops is recorded as failed on restart.
    const second = tasks.runNow(id);
    assert.equal(f.open().list()[0].runs[0].outcome, 'failed');
    f.pending[1]({ cancelled: false });
    await second;
  } finally { f.cleanup(); }
});

test('input is validated: minimum interval, known backend, time zone and a future one-off time', () => {
  const f = fixture();
  try {
    const tasks = f.open();
    assert.throws(() => tasks.create({ ...hourly, schedule: { kind: 'interval', every: 4, unit: 'minutes' } }), { code: 'invalid_scheduled_task' });
    assert.throws(() => tasks.create({ ...hourly, backend: 'hermes' }), { code: 'invalid_scheduled_task' });
    assert.throws(() => tasks.create({ ...hourly, schedule: { kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus' } }), { code: 'invalid_scheduled_task' });
    assert.throws(() => tasks.create({ ...hourly, schedule: { kind: 'once', at: '2026-12-07T11:00:00Z' } }), { code: 'invalid_scheduled_task' });
    const paused = tasks.create({ ...hourly, enabled: false });
    assert.equal(paused.nextRunAt, null);
    assert.equal(tasks.setEnabled(paused.id, true).nextRunAt, '2026-12-07T13:00:00.000Z');
  } finally { f.cleanup(); }
});

test('scheduled task routes are owner-only', async () => {
  const f = fixture();
  const saved = { PARASAUR_BINARY: process.env.PARASAUR_BINARY, COORDINATOR_TOKEN: process.env.COORDINATOR_TOKEN,
    PARASAUR_COORDINATOR_IDENTITY_PATH: process.env.PARASAUR_COORDINATOR_IDENTITY_PATH };
  Object.assign(process.env, { PARASAUR_BINARY: FIXTURE_GAH_BINARY, COORDINATOR_TOKEN: 'scheduled-fixture',
    PARASAUR_COORDINATOR_IDENTITY_PATH: join(f.directory, 'identity.json') });
  resetCachedCoordinatorIdentity();
  const devices = new DeviceAccess(join(f.directory, 'devices.json'));
  const identity = { id: 'fixture-node', name: 'Fixture', origin: 'https://fixture.test' };
  const paired = devices.redeem(devices.create(identity).code, identity.id, identity.origin, 'Fixture phone');
  const app = createServer({ node: { role: 'central', central_url: null }, deviceAccess: devices, scheduledChatTasks: f.open() });
  const server = httpServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const remote = { 'X-Forwarded-For': '198.51.100.9', 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' };
  const post = (headers: Record<string, string>) => fetch(`${base}/api/scheduled-chat-tasks`, { method: 'POST', headers: { ...remote, ...headers }, body: JSON.stringify(hourly) });
  try {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ Cookie: `${DEVICE_COOKIE}=${paired.token}`, Origin: base.replace('http:', 'https:') })).status, 403);
    const owner = { Authorization: 'Bearer scheduled-fixture' };
    assert.equal((await post(owner)).status, 201);
    const listed = await (await fetch(`${base}/api/scheduled-chat-tasks`, { headers: { ...remote, ...owner } })).json() as { tasks: ScheduledChatTask[] };
    assert.equal(listed.tasks.length, 1);
    const invalid = await fetch(`${base}/api/scheduled-chat-tasks`, { method: 'POST', headers: { ...remote, ...owner }, body: '{}' });
    assert.deepEqual([invalid.status, ((await invalid.json()) as { error: string }).error], [400, 'invalid_scheduled_task']);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    resetCachedCoordinatorIdentity(); f.cleanup();
  }
});
