import assert from 'node:assert/strict';
import { createServer as httpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ScheduledChatTask, ScheduledChatTaskInput } from '@git-agent-harness/contracts';
import { nextScheduledRun, ScheduledChatTargetError, ScheduledChatTasks, type ScheduledChatDeps } from './scheduledChatTasks.js';
import { createServer } from './server.js';
import { DeviceAccess, DEVICE_COOKIE } from './deviceAccess.js';
import { FIXTURE_GAH_BINARY } from './fixtureGahHarness.js';
import { resetCachedCoordinatorIdentity } from './coordinatorIdentity.js';

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const at = (text: string) => Date.parse(text);
const HOUR = 3_600_000;
const settle = () => new Promise(done => setImmediate(done));

type Outcome = { cancelled: boolean; reason?: string; chatSeq?: number | null } | Error;

function fixture(options: { start?: string; deadlineMs?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gah-scheduled-chat-'));
  const path = join(directory, 'store', 'tasks.json');
  let clock = at(options.start ?? '2026-12-07T12:00:00Z');
  const calls: Array<{ task: ScheduledChatTask; signal: AbortSignal; finish: (outcome: Outcome) => void }> = [];
  const retired: string[] = [];
  const deps: ScheduledChatDeps = {
    inspect: async (input) => {
      if (input.target.kind === 'session' && input.target.sessionId === 'gone') throw new ScheduledChatTargetError(true, 'The chat no longer exists.');
      return { nodeId: input.nodeId, chatSeq: input.target.kind === 'session' ? 7 : null };
    },
    run: (task, hooks) => new Promise((resolve, reject) => {
      hooks.onSession(task.target.kind === 'session' ? task.target.sessionId : `chat-${calls.length + 1}`);
      calls.push({ task, signal: hooks.signal, finish: outcome => (outcome instanceof Error ? reject(outcome) : resolve(outcome)) });
    }),
    retire: async (_profile, sessionId) => { retired.push(sessionId); }
  };
  const opened: ScheduledChatTasks[] = [];
  const open = () => {
    const tasks = new ScheduledChatTasks(deps, { now: () => clock, path, deadlineMs: options.deadlineMs });
    opened.push(tasks);
    return tasks;
  };
  return {
    directory, path, calls, retired, open,
    advance: (ms: number) => { clock += ms; },
    set: (ms: number) => { clock = ms; },
    now: () => clock,
    readOnly: (yes: boolean) => chmodSync(join(directory, 'store'), yes ? 0o500 : 0o700),
    cleanup: () => {
      for (const tasks of opened) tasks.close();
      try { chmodSync(join(directory, 'store'), 0o700); } catch { /* never created */ }
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

const hourly: ScheduledChatTaskInput = { name: 'Triage', prompt: 'Summarise new issues.', profile: 'parasaur', backend: 'claude', model: null, nodeId: null,
  schedule: { kind: 'interval', every: 1, unit: 'hours' }, target: { kind: 'session', sessionId: 'chat-a' }, enabled: true, allowUnattendedTools: false };

test('daily runs keep their local time across both DST changes', () => {
  const daily = { kind: 'daily' as const, time: '09:00', timeZone: 'America/New_York' };
  assert.equal(iso(nextScheduledRun(daily, at('2026-03-07T15:00:00Z'))), '2026-03-08T13:00:00.000Z');
  assert.equal(iso(nextScheduledRun(daily, at('2026-10-31T14:00:00Z'))), '2026-11-01T14:00:00.000Z');
  assert.equal(iso(nextScheduledRun({ ...daily, time: '02:30' }, at('2026-03-08T05:00:00Z'))), '2026-03-08T07:30:00.000Z');
  const repeated = { ...daily, time: '01:30' };
  assert.equal(iso(nextScheduledRun(repeated, at('2026-11-01T04:00:00Z'))), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(nextScheduledRun(repeated, at('2026-11-01T05:30:00Z'))), '2026-11-02T06:30:00.000Z');
  assert.equal(iso(nextScheduledRun({ kind: 'daily', time: '01:30', timeZone: 'Europe/London' }, at('2026-10-24T23:00:00Z'))), '2026-10-25T00:30:00.000Z');
  assert.equal(iso(nextScheduledRun({ kind: 'weekly', time: '08:15', timeZone: 'Asia/Tokyo', weekday: 1 }, at('2026-12-07T12:00:00Z'))), '2026-12-13T23:15:00.000Z');
  assert.equal(nextScheduledRun({ kind: 'once', at: '2026-12-07T11:00:00Z' }, at('2026-12-07T12:00:00Z')), null);
});

test('a task survives restart, a long downtime fires it once, and interval runs keep their cadence', async () => {
  const f = fixture();
  try {
    const first = f.open();
    const created = await first.create(hourly);
    assert.equal(created.nextRunAt, '2026-12-07T13:00:00.000Z');
    first.close();
    f.advance(5 * HOUR);
    const restarted = f.open();
    assert.deepEqual(restarted.list().tasks.map(task => task.id), [created.id]);
    const started = restarted.tick();
    assert.equal(started.length, 1);
    assert.equal(restarted.tick().length, 0);
    assert.equal(restarted.list().tasks[0].nextRunAt, '2026-12-07T18:00:00.000Z');
    f.calls[0].finish({ cancelled: false, chatSeq: 9 });
    await Promise.all(started);
    // A tick 20 s late does not push the next slot back by 20 s.
    f.advance(HOUR + 20_000);
    await Promise.all(restarted.tick().map(run => (f.calls[1].finish({ cancelled: false }), run)));
    assert.equal(restarted.list().tasks[0].nextRunAt, '2026-12-07T19:00:00.000Z');
    restarted.close();
    const [run] = f.open().list().tasks[0].runs;
    assert.deepEqual([run.outcome, run.sessionId], ['succeeded', 'chat-a']);
  } finally { f.cleanup(); }
});

test('a due run that would overlap the previous one is skipped and recorded', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create(hourly);
    f.advance(HOUR);
    const [first] = tasks.tick();
    f.advance(HOUR);
    assert.equal(tasks.tick().length, 0);
    assert.throws(() => tasks.runNow(id), { code: 'scheduled_task_running' });
    assert.equal(f.calls.length, 1);
    assert.deepEqual(tasks.list().tasks[0].runs.map(run => run.outcome), ['skipped', 'skipped', 'running']);
    f.calls[0].finish({ cancelled: false });
    await first;
    assert.equal(tasks.list().tasks[0].runs[2].outcome, 'succeeded');
  } finally { f.cleanup(); }
});

test('a second scheduler on the same store neither schedules nor writes', async () => {
  const f = fixture();
  try {
    const owner = f.open();
    await owner.create(hourly);
    const second = f.open();
    assert.match(second.list().unavailable ?? '', /Another Parasaur server/);
    await assert.rejects(second.create(hourly), { code: 'scheduled_tasks_unavailable' });
    f.advance(HOUR);
    assert.equal(second.tick().length, 0);
    assert.equal(owner.tick().length, 1);
    assert.equal(f.calls.length, 1);
    f.calls[0].finish({ cancelled: false });
    // Closing the owner releases the store to the next process.
    owner.close();
    assert.equal(f.open().list().unavailable, null);
  } finally { f.cleanup(); }
});

test('a failed write changes nothing: a failed create never runs and a due slot is retried, not consumed', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create(hourly);
    f.readOnly(true);
    await assert.rejects(tasks.create({ ...hourly, name: 'Lost' }));
    await assert.rejects(tasks.update(id, { ...hourly, name: 'Renamed' }));
    assert.throws(() => tasks.setEnabled(id, false));
    assert.deepEqual(tasks.list().tasks.map(task => [task.name, task.enabled]), [['Triage', true]]);
    f.advance(HOUR);
    assert.doesNotThrow(() => tasks.start());
    tasks.close();
    assert.equal(f.calls.length, 0);
    assert.equal(tasks.list().tasks[0].nextRunAt, '2026-12-07T13:00:00.000Z');
    assert.deepEqual(tasks.list().tasks[0].runs, []);
    f.readOnly(false);
    assert.equal(tasks.tick().length, 0, 'a failed dispatch write backs off');
    f.advance(60_000);
    assert.equal(tasks.tick().length, 1);
    f.calls[0].finish({ cancelled: false });
  } finally { f.cleanup(); }
});

test('a corrupt file is moved aside; an unreadable or wrong-shape file is never overwritten', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.directory, 'store'));
    writeFileSync(f.path, '{not json');
    const fresh = f.open();
    assert.equal(fresh.list().unavailable, null);
    assert.ok(readdirSync(join(f.directory, 'store')).some(name => name.startsWith('tasks.json.corrupt-')));
    fresh.close();
    writeFileSync(f.path, '{"tasks":"oops"}');
    const refused = f.open();
    assert.match(refused.list().unavailable ?? '', /shape/);
    await assert.rejects(refused.create(hourly), { code: 'scheduled_tasks_unavailable' });
    assert.equal(readFileSync(f.path, 'utf8'), '{"tasks":"oops"}');
  } finally { f.cleanup(); }
});

test('a bad stored entry is quarantined and does not stop the tasks after it, even at boot', async () => {
  const f = fixture();
  try {
    const first = f.open();
    const good = await first.create(hourly);
    first.close();
    const stored = JSON.parse(readFileSync(f.path, 'utf8'));
    const broken = { ...stored.tasks[0], id: 'broken', schedule: { kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus' } };
    stored.tasks = [broken, { id: 'shapeless' }, ...stored.tasks];
    writeFileSync(f.path, JSON.stringify(stored));
    f.advance(HOUR);
    const tasks = f.open();
    assert.equal(tasks.list().quarantined, 2);
    assert.deepEqual(tasks.list().tasks.map(task => task.id), [good.id]);
    assert.doesNotThrow(() => tasks.start());
    tasks.close();
    assert.equal(f.calls.length, 1);
    f.calls[0].finish({ cancelled: false });
    await settle();
    assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).quarantined.length, 2, 'quarantined entries are kept for repair');
  } finally { f.cleanup(); }
});

test('pausing or deleting a task cancels its run in flight and leaves no phantom running row', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const paused = await tasks.create(hourly);
    const deleted = await tasks.create({ ...hourly, name: 'Other', target: { kind: 'session', sessionId: 'chat-b' } });
    const runs = [tasks.runNow(paused.id), tasks.runNow(deleted.id)];
    tasks.setEnabled(paused.id, false);
    tasks.remove(deleted.id);
    assert.ok(f.calls.every(call => call.signal.aborted));
    for (const call of f.calls) call.finish({ cancelled: true });
    await Promise.all(runs);
    const [run] = tasks.list().tasks[0].runs;
    assert.deepEqual([tasks.list().tasks.length, run.outcome, run.error], [1, 'cancelled', 'The task was paused.']);
  } finally { f.cleanup(); }
});

test('a run past its deadline is cancelled and recorded as such', async () => {
  const f = fixture({ deadlineMs: 20 });
  try {
    const tasks = f.open();
    const { id } = await tasks.create(hourly);
    const run = tasks.runNow(id);
    while (!f.calls[0].signal.aborted) await new Promise(done => setTimeout(done, 5));
    f.calls[0].finish({ cancelled: true });
    await run;
    assert.match(tasks.list().tasks[0].runs[0].error ?? '', /limit/);
  } finally { f.cleanup(); }
});

test('failures back off, repeated failures pause the task, and a broken target suspends it at once', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create({ ...hourly, schedule: { kind: 'daily', time: '09:00', timeZone: 'UTC' } });
    for (let failure = 1; failure <= 5; failure++) {
      f.set(Date.parse(tasks.list().tasks[0].nextRunAt!));
      const started = tasks.tick();
      assert.equal(started.length, 1, `attempt ${failure}`);
      f.calls.at(-1)!.finish(new Error('node offline'));
      await Promise.all(started);
      const task = tasks.list().tasks[0];
      if (failure < 5) {
        assert.equal(Date.parse(task.nextRunAt!) - f.now(), 5 * 60_000 * 2 ** (failure - 1), 'retries sooner than tomorrow');
      } else {
        assert.deepEqual([task.enabled, task.nextRunAt], [false, null]);
        assert.match(task.suspendedReason ?? '', /5 unsuccessful runs/);
      }
    }
    const resumed = tasks.setEnabled(id, true);
    assert.deepEqual([resumed.suspendedReason, resumed.consecutiveFailures], [null, 0]);
    const run = tasks.runNow(id);
    f.calls.at(-1)!.finish(new ScheduledChatTargetError(true, 'The chat is archived.'));
    await run;
    const suspended = tasks.list().tasks[0];
    assert.equal(suspended.enabled, false);
    assert.match(suspended.suspendedReason ?? '', /archived/);
  } finally { f.cleanup(); }
});

test('catch-up after downtime is staggered and concurrent runs are capped', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    for (let index = 0; index < 4; index++) await tasks.create({ ...hourly, name: `Task ${index}`, target: { kind: 'session', sessionId: `chat-${index}` } });
    f.advance(5 * HOUR);
    assert.equal(tasks.tick().length, 1);
    assert.equal(tasks.tick().length, 1);
    assert.equal(tasks.tick().length, 0, 'two runs at once at most');
    assert.throws(() => tasks.runNow(tasks.list().tasks[3].id), { code: 'scheduled_runs_busy' });
    f.calls[0].finish({ cancelled: false });
    await settle();
    assert.equal(tasks.tick().length, 1);
    for (const call of f.calls.slice(1)) call.finish({ cancelled: false });
  } finally { f.cleanup(); }
});

test('a new chat per run keeps the last five chats and archives older ones', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create({ ...hourly, target: { kind: 'new' }, schedule: { kind: 'interval', every: 1, unit: 'hours' } });
    for (let index = 0; index < 7; index++) {
      const run = tasks.runNow(id);
      f.calls.at(-1)!.finish({ cancelled: false });
      await run;
      await settle();
    }
    assert.deepEqual(tasks.list().tasks[0].chats, ['chat-7', 'chat-6', 'chat-5', 'chat-4', 'chat-3']);
    assert.deepEqual(f.retired, ['chat-1', 'chat-2']);
  } finally { f.cleanup(); }
});

test('input is validated: intervals, backend, IANA zone, target, and a spent one-off stays editable', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const invalid = { code: 'invalid_scheduled_task' };
    await assert.rejects(tasks.create({ ...hourly, schedule: { kind: 'interval', every: 4, unit: 'minutes' } }), invalid);
    await assert.rejects(tasks.create({ ...hourly, target: { kind: 'new' }, schedule: { kind: 'interval', every: 30, unit: 'minutes' } }), invalid);
    await assert.rejects(tasks.create({ ...hourly, backend: 'hermes' }), invalid);
    for (const timeZone of ['Mars/Olympus', 'EST', '+05:30', 'europe/london']) {
      await assert.rejects(tasks.create({ ...hourly, schedule: { kind: 'daily', time: '09:00', timeZone } }), invalid, timeZone);
    }
    await assert.rejects(tasks.create({ ...hourly, target: { kind: 'session', sessionId: 'default' } }), invalid);
    await assert.rejects(tasks.create({ ...hourly, target: { kind: 'session', sessionId: 'gone' } }), invalid);
    await assert.rejects(tasks.create({ ...hourly, schedule: { kind: 'once', at: '2026-12-07T11:00:00Z' } }), invalid);
    const once = await tasks.create({ ...hourly, schedule: { kind: 'once', at: '2026-12-07T13:00:00Z' } });
    f.advance(2 * HOUR);
    const renamed = await tasks.update(once.id, { ...hourly, name: 'Renamed', schedule: { kind: 'once', at: '2026-12-07T13:00:00Z' } });
    assert.deepEqual([renamed.name, renamed.nextRunAt], ['Renamed', null]);
    const paused = await tasks.create({ ...hourly, enabled: false });
    assert.equal(paused.nextRunAt, null);
    assert.equal(tasks.setEnabled(paused.id, true).nextRunAt, '2026-12-07T15:00:00.000Z');
  } finally { f.cleanup(); }
});

test('scheduled task routes are owner-only and audited', async () => {
  const f = fixture();
  const saved = { PARASAUR_BINARY: process.env.PARASAUR_BINARY, COORDINATOR_TOKEN: process.env.COORDINATOR_TOKEN,
    PARASAUR_COORDINATOR_IDENTITY_PATH: process.env.PARASAUR_COORDINATOR_IDENTITY_PATH, PARASAUR_MUTATION_STORE_PATH: process.env.PARASAUR_MUTATION_STORE_PATH };
  Object.assign(process.env, { PARASAUR_BINARY: FIXTURE_GAH_BINARY, COORDINATOR_TOKEN: 'scheduled-fixture',
    PARASAUR_COORDINATOR_IDENTITY_PATH: join(f.directory, 'identity.json'), PARASAUR_MUTATION_STORE_PATH: join(f.directory, 'mutations') });
  resetCachedCoordinatorIdentity();
  const devices = new DeviceAccess(join(f.directory, 'devices.json'));
  const identity = { id: 'fixture-node', name: 'Fixture', origin: 'https://fixture.test' };
  const paired = devices.redeem(devices.create(identity).code, identity.id, identity.origin, 'Fixture phone');
  const app = createServer({ node: { role: 'central', central_url: null }, deviceAccess: devices, scheduledChatTasks: f.open() });
  const server = httpServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const remote = { 'X-Forwarded-For': '198.51.100.9', 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' };
  let key = 0;
  const post = (headers: Record<string, string>, body: unknown = hourly) => fetch(`${base}/api/scheduled-chat-tasks`, { method: 'POST',
    headers: { ...remote, 'Idempotency-Key': `scheduled-fixture-key-${++key}`, ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ Cookie: `${DEVICE_COOKIE}=${paired.token}`, Origin: base.replace('http:', 'https:') })).status, 403);
    const owner = { Authorization: 'Bearer scheduled-fixture' };
    assert.equal((await post(owner)).status, 201);
    const listed = await (await fetch(`${base}/api/scheduled-chat-tasks`, { headers: { ...remote, ...owner } })).json() as { tasks: ScheduledChatTask[] };
    assert.equal(listed.tasks.length, 1);
    const invalid = await post(owner, {});
    assert.deepEqual([invalid.status, ((await invalid.json()) as { error: string }).error], [400, 'invalid_scheduled_task']);
    const unkeyed = await fetch(`${base}/api/scheduled-chat-tasks`, { method: 'POST', headers: { ...remote, ...owner }, body: JSON.stringify(hourly) });
    assert.equal(unkeyed.status, 400);
    const audit = readFileSync(join(f.directory, 'mutations', 'audit.jsonl'), 'utf8');
    assert.match(audit, /"actor":"owner","operation":"scheduled_chat.create".*"result":"completed"/);
    assert.ok(existsSync(join(f.directory, 'mutations')));
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    resetCachedCoordinatorIdentity(); f.cleanup();
  }
});
