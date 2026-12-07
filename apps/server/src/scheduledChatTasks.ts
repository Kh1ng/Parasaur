/**
 * Owner-defined prompts that the server sends to manager chat on a schedule.
 * A run is an ordinary chat turn (see `sendScheduledChatMessage`), so
 * permission mode, quota handoff and node routing are the ones a person gets.
 * Tasks live in one local JSON file, replaced atomically.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Router, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { ScheduledChatRun, ScheduledChatSchedule, ScheduledChatTask, ScheduledChatTaskInput } from '@git-agent-harness/contracts';
import { preserveCorruptFile, writeFileAtomic } from './atomicFile.js';

export const SCHEDULED_CHAT_BACKENDS: readonly string[] = ['claude', 'codex', 'vibe', 'agy'];
export const MAX_SCHEDULED_CHAT_TASKS = 50;
export const MIN_SCHEDULED_CHAT_INTERVAL_MINUTES = 5;
const RUN_HISTORY = 10;
const TICK_MS = 30_000;
const DAY_MS = 86_400_000;

type ErrorCode = 'invalid_scheduled_task' | 'scheduled_task_not_found' | 'scheduled_task_limit' | 'scheduled_task_running';
const STATUS: Record<ErrorCode, number> = {
  invalid_scheduled_task: 400, scheduled_task_not_found: 404, scheduled_task_limit: 409, scheduled_task_running: 409
};

export class ScheduledChatTaskError extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message); }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock time `ms` shows in `timeZone`, encoded as a UTC timestamp. */
function wallClock(ms: number, timeZone: string): number {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(timeZone, format);
  }
  const part = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
}

/** The instant a local wall time names. Offsets a day either side bracket any
 * DST change: a repeated time runs at its first occurrence, and a skipped
 * time runs as far after the skip as it was into it (02:30 becomes 03:30). */
function instantOf(wall: number, timeZone: string): number {
  const offset = (ms: number) => wallClock(ms, timeZone) - Math.floor(ms / 1000) * 1000;
  const candidates = [wall - offset(wall - DAY_MS), wall - offset(wall + DAY_MS)];
  const valid = candidates.filter(ms => wallClock(ms, timeZone) === wall);
  return valid.length > 0 ? Math.min(...valid) : Math.max(...candidates);
}

/** The first run strictly after `after`, or null when the schedule is spent.
 * Computing from "now" rather than from the missed slot is what makes a
 * downtime collapse into one catch-up run. */
export function nextScheduledRun(schedule: ScheduledChatSchedule, after: number): number | null {
  switch (schedule.kind) {
    case 'once': {
      const at = Date.parse(schedule.at);
      return at > after ? at : null;
    }
    case 'interval':
      return after + schedule.every * (schedule.unit === 'hours' ? 3_600_000 : 60_000);
    case 'daily':
    case 'weekly': {
      const [hour, minute] = schedule.time.split(':').map(Number);
      const today = new Date(wallClock(after, schedule.timeZone));
      for (let day = 0; day <= 8; day++) {
        const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, hour, minute));
        if (schedule.kind === 'weekly' && date.getUTCDay() !== schedule.weekday) continue;
        const at = instantOf(date.getTime(), schedule.timeZone);
        if (at > after) return at;
      }
      return null;
    }
  }
}

function text(value: unknown, field: string, max: number, multiline = false): string {
  const control = multiline ? /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\0-\x1f\x7f]/;
  if (typeof value !== 'string' || !value.trim() || value.length > max || control.test(value)) {
    throw new ScheduledChatTaskError('invalid_scheduled_task', `${field} must be 1 to ${max} characters.`);
  }
  return value;
}

function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(value)) {
    throw new ScheduledChatTaskError('invalid_scheduled_task', `${field} is not a valid identifier.`);
  }
  return value;
}

function validTimeZone(value: unknown): string {
  const zone = text(value, 'timeZone', 64);
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch {
    throw new ScheduledChatTaskError('invalid_scheduled_task', 'timeZone is not a known IANA time zone.');
  }
  return zone;
}

function parseSchedule(value: unknown, now: number): ScheduledChatSchedule {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const invalid = (message: string) => new ScheduledChatTaskError('invalid_scheduled_task', message);
  switch (raw.kind) {
    case 'once': {
      const at = typeof raw.at === 'string' ? Date.parse(raw.at) : NaN;
      if (!Number.isFinite(at) || at <= now) throw invalid('A one-off run needs a time in the future.');
      return { kind: 'once', at: new Date(at).toISOString() };
    }
    case 'interval': {
      const unit = raw.unit === 'hours' ? 'hours' : raw.unit === 'minutes' ? 'minutes' : null;
      const every = raw.every;
      if (!unit || typeof every !== 'number' || !Number.isInteger(every) || every < 1
        || every * (unit === 'hours' ? 60 : 1) < MIN_SCHEDULED_CHAT_INTERVAL_MINUTES || every * (unit === 'hours' ? 60 : 1) > 7 * 24 * 60) {
        throw invalid(`An interval must be a whole number of minutes or hours, from ${MIN_SCHEDULED_CHAT_INTERVAL_MINUTES} minutes to 7 days.`);
      }
      return { kind: 'interval', every, unit };
    }
    case 'daily':
    case 'weekly': {
      if (typeof raw.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw.time)) throw invalid('time must be HH:MM.');
      const timeZone = validTimeZone(raw.timeZone);
      if (raw.kind === 'daily') return { kind: 'daily', time: raw.time, timeZone };
      if (typeof raw.weekday !== 'number' || !Number.isInteger(raw.weekday) || raw.weekday < 0 || raw.weekday > 6) throw invalid('weekday must be 0 (Sunday) to 6.');
      return { kind: 'weekly', time: raw.time, timeZone, weekday: raw.weekday };
    }
    default:
      throw invalid('schedule.kind must be once, interval, daily or weekly.');
  }
}

/** Validates untrusted route input into a task's editable fields. */
export function parseScheduledChatTaskInput(body: unknown, now: number): ScheduledChatTaskInput {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const target = (raw.target && typeof raw.target === 'object' ? raw.target : {}) as Record<string, unknown>;
  if (typeof raw.backend !== 'string' || !SCHEDULED_CHAT_BACKENDS.includes(raw.backend)) {
    throw new ScheduledChatTaskError('invalid_scheduled_task', `backend must be one of ${SCHEDULED_CHAT_BACKENDS.join(', ')}.`);
  }
  if (target.kind !== 'new' && target.kind !== 'session') throw new ScheduledChatTaskError('invalid_scheduled_task', 'target.kind must be new or session.');
  return {
    name: text(raw.name, 'name', 120).trim(),
    prompt: text(raw.prompt, 'prompt', 20_000, true),
    profile: text(raw.profile, 'profile', 128),
    backend: raw.backend,
    model: raw.model === null || raw.model === undefined || raw.model === '' ? null : text(raw.model, 'model', 200),
    nodeId: raw.nodeId === null || raw.nodeId === undefined || raw.nodeId === '' ? null : id(raw.nodeId, 'nodeId'),
    schedule: parseSchedule(raw.schedule, now),
    target: target.kind === 'session' ? { kind: 'session', sessionId: id(target.sessionId, 'target.sessionId') } : { kind: 'new' },
    enabled: raw.enabled !== false
  };
}

/** Starts one chat turn for a task; `onSession` names the chat as soon as it is known. */
export type ScheduledChatRunner = (task: ScheduledChatTask, onSession: (sessionId: string) => void) => Promise<{ cancelled: boolean }>;

function storePath(): string {
  return process.env.PARASAUR_SCHEDULED_CHAT_TASKS_PATH || resolve(process.cwd(), 'config/scheduled-chat-tasks.json');
}

export class ScheduledChatTasks {
  private tasks: ScheduledChatTask[] = [];
  private readonly running = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private readonly path: string;

  constructor(private readonly run: ScheduledChatRunner, options: { now?: () => number; path?: string } = {}) {
    this.now = options.now ?? Date.now;
    this.path = options.path ?? storePath();
    this.load();
  }

  private iso(ms: number | null): string | null {
    return ms === null ? null : new Date(ms).toISOString();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      const data = JSON.parse(readFileSync(this.path, 'utf8')) as { tasks?: ScheduledChatTask[] };
      this.tasks = Array.isArray(data.tasks) ? data.tasks.filter(task => typeof task?.id === 'string' && Array.isArray(task.runs)) : [];
    } catch (error) {
      const preserved = (error as NodeJS.ErrnoException).code ? null : preserveCorruptFile(this.path);
      console.error(`error: scheduled chat tasks ${this.path} are unreadable; starting with none${preserved ? ` and moved the file to ${preserved}` : ''}.`);
      return;
    }
    // A run cannot outlive the process that started it.
    let interrupted = false;
    for (const run of this.tasks.flatMap(task => task.runs)) {
      if (run.outcome !== 'running') continue;
      Object.assign(run, { outcome: 'failed', finishedAt: this.iso(this.now()), error: 'The server stopped during this run.' });
      interrupted = true;
    }
    if (interrupted) this.save();
  }

  private save(): void {
    writeFileAtomic(this.path, `${JSON.stringify({ tasks: this.tasks }, null, 2)}\n`);
  }

  private find(id: string): ScheduledChatTask {
    const task = this.tasks.find(item => item.id === id);
    if (!task) throw new ScheduledChatTaskError('scheduled_task_not_found', 'No scheduled task has that id.');
    return task;
  }

  list(): ScheduledChatTask[] {
    return structuredClone(this.tasks);
  }

  create(body: unknown): ScheduledChatTask {
    if (this.tasks.length >= MAX_SCHEDULED_CHAT_TASKS) {
      throw new ScheduledChatTaskError('scheduled_task_limit', `At most ${MAX_SCHEDULED_CHAT_TASKS} scheduled tasks are allowed.`);
    }
    const now = this.now();
    const input = parseScheduledChatTaskInput(body, now);
    const task: ScheduledChatTask = {
      ...input, id: randomUUID(), createdAt: this.iso(now)!, updatedAt: this.iso(now)!,
      nextRunAt: input.enabled ? this.iso(nextScheduledRun(input.schedule, now)) : null, runs: []
    };
    this.tasks.push(task);
    this.save();
    return structuredClone(task);
  }

  update(id: string, body: unknown): ScheduledChatTask {
    const task = this.find(id);
    const now = this.now();
    const input = parseScheduledChatTaskInput(body, now);
    Object.assign(task, input, { updatedAt: this.iso(now), nextRunAt: input.enabled ? this.iso(nextScheduledRun(input.schedule, now)) : null });
    this.save();
    return structuredClone(task);
  }

  /** Pausing drops the next run; resuming schedules from now, so runs missed while paused never fire. */
  setEnabled(id: string, enabled: boolean): ScheduledChatTask {
    const task = this.find(id);
    const now = this.now();
    Object.assign(task, { enabled, updatedAt: this.iso(now), nextRunAt: enabled ? this.iso(nextScheduledRun(task.schedule, now)) : null });
    this.save();
    return structuredClone(task);
  }

  remove(id: string): void {
    this.find(id);
    this.tasks = this.tasks.filter(task => task.id !== id);
    this.save();
  }

  /** Fires every due task once and advances its next run before starting it,
   * so a crash mid-run cannot fire the same slot again. Returns the started
   * runs so tests can await them. */
  tick(): Promise<void>[] {
    const now = this.now();
    const started: Promise<void>[] = [];
    for (const task of this.tasks) {
      if (!task.enabled || task.nextRunAt === null || Date.parse(task.nextRunAt) > now) continue;
      task.nextRunAt = this.iso(nextScheduledRun(task.schedule, now));
      const run = this.fire(task, now);
      if (run) started.push(run);
    }
    return started;
  }

  /** Runs a task now without moving its schedule. */
  runNow(id: string): Promise<void> {
    const task = this.find(id);
    const run = this.fire(task, this.now());
    if (!run) throw new ScheduledChatTaskError('scheduled_task_running', 'This task is still running; the overlapping run was skipped.');
    return run;
  }

  private fire(task: ScheduledChatTask, now: number): Promise<void> | undefined {
    const record = (run: ScheduledChatRun) => { task.runs = [run, ...task.runs].slice(0, RUN_HISTORY); };
    if (this.running.has(task.id)) {
      record({ startedAt: this.iso(now)!, finishedAt: this.iso(now), outcome: 'skipped', sessionId: null, error: 'The previous run had not finished.' });
      this.save();
      return undefined;
    }
    const run: ScheduledChatRun = {
      startedAt: this.iso(now)!, finishedAt: null, outcome: 'running',
      sessionId: task.target.kind === 'session' ? task.target.sessionId : null, error: null
    };
    record(run);
    this.save();
    this.running.add(task.id);
    return this.run(structuredClone(task), (sessionId) => { run.sessionId = sessionId; this.save(); })
      .then(({ cancelled }) => {
        run.outcome = cancelled ? 'cancelled' : 'succeeded';
        if (cancelled) run.error = 'The turn was cancelled, for example by an unanswered permission request.';
      })
      .catch((error: unknown) => {
        run.outcome = 'failed';
        run.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      })
      .finally(() => {
        run.finishedAt = this.iso(this.now());
        this.running.delete(task.id);
        try { this.save(); } catch (error) { console.error(`error: could not record scheduled chat run: ${String(error)}`); }
      });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try { this.tick(); } catch (error) { console.error(`error: scheduled chat tick failed: ${String(error)}`); }
    }, TICK_MS);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** Mounted behind `requireOwner`. Running a task starts a provider process, hence the limit. */
export function scheduledChatTasksRouter(tasks: ScheduledChatTasks): Router {
  const router = Router();
  router.use(rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }));
  const answer = (res: Response, status: number, act: () => unknown) => {
    try {
      res.status(status).json(act() ?? {});
    } catch (error) {
      if (!(error instanceof ScheduledChatTaskError)) throw error;
      res.status(STATUS[error.code]).json({ error: error.code, message: error.message });
    }
  };
  router.get('/', (_req, res) => answer(res, 200, () => ({
    tasks: tasks.list(),
    limits: { maxTasks: MAX_SCHEDULED_CHAT_TASKS, minIntervalMinutes: MIN_SCHEDULED_CHAT_INTERVAL_MINUTES, backends: SCHEDULED_CHAT_BACKENDS }
  })));
  router.post('/', (req, res) => answer(res, 201, () => tasks.create(req.body)));
  router.put('/:id', (req, res) => answer(res, 200, () => tasks.update(req.params.id, req.body)));
  router.delete('/:id', (req, res) => answer(res, 200, () => { tasks.remove(req.params.id); }));
  router.post('/:id/pause', (req, res) => answer(res, 200, () => tasks.setEnabled(req.params.id, false)));
  router.post('/:id/resume', (req, res) => answer(res, 200, () => tasks.setEnabled(req.params.id, true)));
  router.post('/:id/run', (req, res) => answer(res, 202, () => { void tasks.runNow(req.params.id); }));
  return router;
}
