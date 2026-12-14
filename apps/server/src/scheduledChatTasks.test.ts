import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as httpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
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
const MINUTE = 60_000;
const settle = () => new Promise(done => setImmediate(done));
const here = dirname(fileURLToPath(import.meta.url));

type Outcome = { cancelled: boolean; reason?: string; chat?: { title: string | null; seq: number } } | Error;

function fixture(options: { start?: string; deadlineMs?: number; settleGraceMs?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gah-scheduled-chat-'));
  const path = join(directory, 'store', 'tasks.json');
  let clock = at(options.start ?? '2026-12-07T12:00:00Z');
  const calls: Array<{ task: ScheduledChatTask; signal: AbortSignal; finish: (outcome: Outcome) => void }> = [];
  const retired: string[] = [];
  /** Chats someone renamed or wrote to after their run. */
  const adopted = new Set<string>();
  const deps: ScheduledChatDeps = {
    inspect: async (input) => {
      if (input.target.kind === 'session' && input.target.sessionId === 'gone') throw new ScheduledChatTargetError(true, 'The chat no longer exists.');
      return { nodeId: input.nodeId };
    },
    run: (task, hooks) => new Promise((resolve, reject) => {
      hooks.onSession(task.target.kind === 'session' ? task.target.sessionId : `chat-${calls.length + 1}`);
      calls.push({ task, signal: hooks.signal, finish: outcome => (outcome instanceof Error ? reject(outcome) : resolve(outcome)) });
    }),
    retire: async (_profile, chat) => {
      if (adopted.has(chat.sessionId)) return 'kept';
      retired.push(chat.sessionId);
      return 'archived';
    }
  };
  const opened: ScheduledChatTasks[] = [];
  const open = (extra: Partial<ScheduledChatDeps> = {}) => {
    const tasks = new ScheduledChatTasks({ ...deps, ...extra }, { now: () => clock, path, deadlineMs: options.deadlineMs, settleGraceMs: options.settleGraceMs });
    opened.push(tasks);
    return tasks;
  };
  return {
    directory, path, calls, retired, adopted, open,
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
  schedule: { kind: 'interval', every: 1, unit: 'hours' }, target: { kind: 'session', sessionId: 'chat-a' }, enabled: true };
const newChat: ScheduledChatTaskInput = { ...hourly, target: { kind: 'new' } };

/** A scheduler in its own process, so the lock is tested across real PIDs. */
async function otherProcess(path: string, hold: boolean): Promise<{ child: ChildProcess; unavailable: string | null }> {
  const module = resolve(here, 'scheduledChatTasks.ts');
  const code = `const { ScheduledChatTasks } = await import(${JSON.stringify(module)});
    const tasks = new ScheduledChatTasks({ inspect: async () => ({ nodeId: null }), run: async () => ({ cancelled: false }), retire: async () => 'kept' }, { path: ${JSON.stringify(path)} });
    console.log(JSON.stringify({ unavailable: tasks.list().unavailable }));
    if (${hold}) process.stdin.resume(); else tasks.close();`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: resolve(here, '..'), stdio: ['pipe', 'pipe', 'inherit'] });
  const [line] = await once(child.stdout!, 'data') as [Buffer];
  return { child, unavailable: (JSON.parse(line.toString()) as { unavailable: string | null }).unavailable };
}

test('the store lock is held across processes, survives a dead holder, and is re-checked before every write', async () => {
  const f = fixture();
  try {
    const owner = f.open();
    await owner.create(hourly);
    const blocked = await otherProcess(f.path, false);
    await once(blocked.child, 'exit');
    assert.match(blocked.unavailable ?? '', /Another Parasaur server \(process \d+\)/);
    owner.close();
    const holder = await otherProcess(f.path, true);
    assert.equal(holder.unavailable, null);
    assert.match(f.open().list().unavailable ?? '', new RegExp(`process ${holder.child.pid}`));
    holder.child.kill('SIGKILL');
    await once(holder.child, 'exit');
    // The holder is gone: its lock is stale and is taken over.
    const next = f.open();
    assert.equal(next.list().unavailable, null);
    // Someone else's lock replaced ours: the next write is refused, nothing is overwritten.
    writeFileSync(`${f.path}.lock`, JSON.stringify({ pid: process.pid, start: null, token: 'someone-else' }));
    await assert.rejects(next.create(hourly), { code: 'scheduled_tasks_unavailable' });
    assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).tasks.length, 1);
    assert.match(next.list().unavailable ?? '', /lost its lock/);
  } finally { f.cleanup(); }
});

test('a closed scheduler never writes again, even when a run settles afterwards', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create(hourly);
    const run = tasks.runNow(id);
    tasks.close();
    f.calls[0].finish({ cancelled: false });
    await run;
    assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).tasks[0].runs[0].outcome, 'running');
    assert.ok(!existsSync(`${f.path}.lock`));
  } finally { f.cleanup(); }
});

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
    f.calls[0].finish({ cancelled: false });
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
    tasks.stop();
    assert.equal(f.calls.length, 0);
    assert.equal(tasks.list().tasks[0].nextRunAt, '2026-12-07T13:00:00.000Z');
    assert.deepEqual(tasks.list().tasks[0].runs, []);
    f.readOnly(false);
    assert.equal(tasks.tick().length, 0, 'a failed dispatch write backs off');
    f.advance(MINUTE);
    assert.equal(tasks.tick().length, 1);
    f.calls[0].finish({ cancelled: false });
  } finally { f.cleanup(); }
});

test('a result that cannot be written is kept pending, not adopted, and retention waits for it', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create(newChat);
    for (let index = 0; index < 5; index++) {
      f.advance(HOUR);
      const run = tasks.runNow(id);
      f.calls.at(-1)!.finish({ cancelled: false, chat: { title: 'Triage', seq: 4 } });
      await run;
    }
    f.advance(HOUR);
    const run = tasks.runNow(id);
    f.readOnly(true);
    f.calls.at(-1)!.finish({ cancelled: false, chat: { title: 'Triage', seq: 4 } });
    await run;
    await settle();
    assert.equal(tasks.list().tasks[0].runs[0].outcome, 'running', 'memory matches the file');
    assert.deepEqual(f.retired, []);
    f.readOnly(false);
    tasks.tick();
    await settle();
    assert.equal(tasks.list().tasks[0].runs[0].outcome, 'succeeded');
    assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).tasks[0].runs[0].outcome, 'succeeded');
    assert.deepEqual(f.retired, ['chat-1']);
  } finally { f.cleanup(); }
});

test('restart recovery that cannot be written stays pending until it can', async () => {
  const f = fixture();
  try {
    const first = f.open();
    const { id } = await first.create(hourly);
    void first.runNow(id);
    first.close();
    f.readOnly(true);
    const restarted = f.open();
    assert.equal(restarted.list().tasks[0].runs[0].outcome, 'running');
    f.readOnly(false);
    restarted.tick();
    assert.equal(restarted.list().tasks[0].runs[0].outcome, 'failed');
    assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).tasks[0].runs[0].outcome, 'failed');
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
    refused.close();
    rmSync(f.path);
    mkdirSync(f.path);
    assert.match(f.open().list().unavailable ?? '', /Cannot read/);
  } finally { f.cleanup(); }
});

test('a bad stored entry, including a bad timestamp, is quarantined and does not stop the tasks after it', async () => {
  const f = fixture();
  try {
    const first = f.open();
    const good = await first.create(hourly);
    first.close();
    const stored = JSON.parse(readFileSync(f.path, 'utf8'));
    const broken = { ...stored.tasks[0], id: 'broken', schedule: { kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus' } };
    const badTime = { ...stored.tasks[0], id: 'bad-time', nextRunAt: 'soon' };
    const unsafe = ['agy', 'openhands'].map(backend => ({ ...stored.tasks[0], id: backend, backend }));
    stored.tasks = [broken, badTime, { id: 'shapeless' }, ...unsafe, ...stored.tasks];
    writeFileSync(f.path, JSON.stringify(stored));
    f.advance(HOUR);
    const tasks = f.open();
    assert.equal(tasks.list().quarantined, 5);
    assert.deepEqual(tasks.list().tasks.map(task => task.id), [good.id]);
    assert.doesNotThrow(() => tasks.start());
    tasks.stop();
    assert.equal(f.calls.length, 1);
    f.calls[0].finish({ cancelled: false });
    await settle();
    assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).quarantined.length, 5, 'quarantined entries are kept for repair');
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

test('a run that ignores its deadline is still settled and frees its slot', async () => {
  const f = fixture({ deadlineMs: 20, settleGraceMs: 20 });
  try {
    // A runner stuck before it reaches the provider, deaf to the abort.
    const tasks = f.open({ run: () => new Promise(() => undefined) });
    const { id } = await tasks.create(hourly);
    // The scheduler's own timers are unref'd; keep this bare test's loop alive.
    const keepAlive = setInterval(() => undefined, 10);
    try { await tasks.runNow(id); } finally { clearInterval(keepAlive); }
    const [run] = tasks.list().tasks[0].runs;
    assert.equal(run.outcome, 'cancelled');
    assert.match(run.error ?? '', /limit/);
    assert.doesNotThrow(() => void tasks.runNow(id), 'the slot is free again');
  } finally { f.cleanup(); }
});

test('failures back off without losing the cadence, then pause the task; a broken target suspends it at once', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create({ ...hourly, schedule: { kind: 'interval', every: 5, unit: 'minutes' } });
    const slot = tasks.list().tasks[0].nextRunAt;
    for (let failure = 1; failure <= 5; failure++) {
      const task = tasks.list().tasks[0];
      f.set(Date.parse(task.retryAt ?? task.nextRunAt!));
      const started = tasks.tick();
      assert.equal(started.length, 1, `attempt ${failure}`);
      f.calls.at(-1)!.finish(new Error('node offline'));
      await Promise.all(started);
      const after = tasks.list().tasks[0];
      if (failure < 5) {
        assert.equal(Date.parse(after.retryAt!) - f.now(), 5 * MINUTE * 2 ** (failure - 1));
        // The regular slot, now passed, does not cut the backoff short.
        f.set(Date.parse(after.retryAt!) - 1);
        assert.equal(tasks.tick().length, 0);
      } else {
        assert.deepEqual([after.enabled, after.nextRunAt, after.retryAt], [false, null, null]);
        assert.match(after.suspendedReason ?? '', /5 unsuccessful runs/);
      }
    }
    assert.ok(slot);
    const resumed = tasks.setEnabled(id, true);
    assert.deepEqual([resumed.suspendedReason, resumed.consecutiveFailures, resumed.retryAt], [null, 0, null]);
    const run = tasks.runNow(id);
    f.calls.at(-1)!.finish(new ScheduledChatTargetError(true, 'The chat is archived.'));
    await run;
    const suspended = tasks.list().tasks[0];
    assert.equal(suspended.enabled, false);
    assert.match(suspended.suspendedReason ?? '', /archived/);
  } finally { f.cleanup(); }
});

test('a retry keeps the interval cadence of the regular slot', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    await tasks.create(hourly);
    f.advance(HOUR);
    let started = tasks.tick();
    f.calls[0].finish(new Error('provider error'));
    await Promise.all(started);
    f.advance(5 * MINUTE);
    started = tasks.tick();
    f.calls[1].finish({ cancelled: false });
    await Promise.all(started);
    assert.deepEqual([tasks.list().tasks[0].nextRunAt, tasks.list().tasks[0].retryAt], ['2026-12-07T14:00:00.000Z', null]);
  } finally { f.cleanup(); }
});

test('a new chat per run never opens chats faster than the hourly floor, even when retrying', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create(newChat);
    f.advance(HOUR);
    const started = tasks.tick();
    f.calls[0].finish(new Error('provider error after the chat was created'));
    await Promise.all(started);
    f.advance(5 * MINUTE);
    assert.equal(tasks.tick().length, 0);
    assert.throws(() => tasks.runNow(id), { code: 'scheduled_task_too_soon' });
    f.advance(55 * MINUTE);
    assert.equal(tasks.tick().length, 1);
    f.calls[1].finish({ cancelled: false });
  } finally { f.cleanup(); }
});

test('a due run that would overlap is skipped and recorded, and skips never push out the running row', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create({ ...hourly, schedule: { kind: 'interval', every: 5, unit: 'minutes' } });
    f.advance(5 * MINUTE);
    const [first] = tasks.tick();
    for (let skip = 0; skip < 12; skip++) {
      f.advance(5 * MINUTE);
      assert.equal(tasks.tick().length, 0);
    }
    assert.throws(() => tasks.runNow(id), { code: 'scheduled_task_running' });
    assert.equal(f.calls.length, 1);
    const runs = tasks.list().tasks[0].runs;
    assert.equal(runs.filter(run => run.outcome === 'skipped').length, 10);
    assert.equal(runs.filter(run => run.outcome === 'running').length, 1);
    f.calls[0].finish({ cancelled: false });
    await first;
    assert.ok(tasks.list().tasks[0].runs.some(run => run.outcome === 'succeeded'));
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

test('a new chat per run keeps its last five chats, archives older ones, and lets go of chats people adopted', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const { id } = await tasks.create(newChat);
    f.adopted.add('chat-2');
    for (let index = 0; index < 8; index++) {
      f.advance(HOUR);
      const run = tasks.runNow(id);
      f.calls.at(-1)!.finish({ cancelled: false, chat: { title: 'Triage', seq: 4 } });
      await run;
      await settle();
    }
    assert.deepEqual(tasks.list().tasks[0].chats.map(chat => chat.sessionId), ['chat-8', 'chat-7', 'chat-6', 'chat-5', 'chat-4']);
    assert.deepEqual(tasks.list().tasks[0].chats[0], { sessionId: 'chat-8', title: 'Triage', seq: 4 });
    assert.deepEqual(f.retired, ['chat-1', 'chat-3']);
  } finally { f.cleanup(); }
});

test('input is validated: intervals, backend, IANA zone, target, and a spent one-off stays editable', async () => {
  const f = fixture();
  try {
    const tasks = f.open();
    const invalid = { code: 'invalid_scheduled_task' };
    await assert.rejects(tasks.create({ ...hourly, schedule: { kind: 'interval', every: 4, unit: 'minutes' } }), invalid);
    await assert.rejects(tasks.create({ ...newChat, schedule: { kind: 'interval', every: 30, unit: 'minutes' } }), invalid);
    for (const backend of ['hermes', 'agy', 'openhands', 'vibe']) {
      await assert.rejects(tasks.create({ ...hourly, backend }), invalid);
    }
    for (const timeZone of ['Mars/Olympus', 'EST', '+05:30', 'europe/london', 'Europe/LONDON']) {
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
