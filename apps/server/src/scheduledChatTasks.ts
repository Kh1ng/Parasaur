/**
 * Owner-defined prompts that the server sends to manager chat on a schedule.
 * A run is a chat turn on the user's own path (managerChat/scheduledChatRunner.ts)
 * with the unattended rules that file describes. Tasks live in one local JSON
 * file, replaced atomically and only after the change is on disk; one server
 * process at a time holds the file's lock and schedules from it.
 */

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { ScheduledChatRun, ScheduledChatSchedule, ScheduledChatTask, ScheduledChatTaskInput, ScheduledChatTaskList } from '@git-agent-harness/contracts';
import { preserveCorruptFile, writeFileAtomic } from './atomicFile.js';
import type { mutationSafety } from './mutationSafety.js';

export const SCHEDULED_CHAT_BACKENDS: readonly string[] = ['claude', 'codex', 'vibe', 'agy'];
export const MAX_SCHEDULED_CHAT_TASKS = 50;
export const MIN_SCHEDULED_CHAT_INTERVAL_MINUTES = 5;
/** Each run of a `new` target opens a chat and a worktree. */
export const MIN_NEW_CHAT_INTERVAL_MINUTES = 60;
const RUN_HISTORY = 10;
const KEPT_CHATS = 5;
const TICK_MS = 30_000;
const DAY_MS = 86_400_000;
const MAX_CONCURRENT_RUNS = 2;
/** At most this many runs start per tick, so a catch-up after downtime is staggered. */
const STARTS_PER_TICK = 1;
const FAILURES_BEFORE_PAUSE = 5;
const RETRY_BASE_MS = 5 * 60_000;
const WRITE_RETRY_MS = 60_000;
const DEFAULT_DEADLINE_MS = 60 * 60_000;

type ErrorCode = 'invalid_scheduled_task' | 'scheduled_task_not_found' | 'scheduled_task_limit' | 'scheduled_task_running' | 'scheduled_runs_busy' | 'scheduled_tasks_unavailable';
const STATUS: Record<ErrorCode, number> = {
  invalid_scheduled_task: 400, scheduled_task_not_found: 404, scheduled_task_limit: 409, scheduled_task_running: 409,
  scheduled_runs_busy: 409, scheduled_tasks_unavailable: 503
};

export class ScheduledChatTaskError extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message); }
}

/** A target problem. Permanent ones (gone, archived, moved, refused) suspend
 * the task until the owner edits it; anything else is retried with backoff. */
export class ScheduledChatTargetError extends Error {
  constructor(readonly permanent: boolean, message: string) { super(message); this.name = 'ScheduledChatTargetError'; }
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

const periodMs = (schedule: Extract<ScheduledChatSchedule, { kind: 'interval' }>) => schedule.every * (schedule.unit === 'hours' ? 3_600_000 : 60_000);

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

let zones: Set<string> | undefined;
/** An IANA name, exactly as spelled there. The runtime's list can lag
 * renames (Asia/Kolkata), so a well-formed Area/Location name the runtime
 * accepts also passes; abbreviations, offsets and other casings do not. */
function validTimeZone(value: unknown): string {
  zones ??= new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);
  const known = typeof value === 'string' && (zones.has(value) || (/^[A-Z][A-Za-z_-]*(\/[A-Z0-9][A-Za-z0-9_+-]*)+$/.test(value) && (() => {
    try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; }
  })()));
  if (!known) throw new ScheduledChatTaskError('invalid_scheduled_task', 'timeZone must be an IANA zone name such as Europe/London.');
  return value;
}

function parseSchedule(value: unknown, now: number, newChat: boolean): ScheduledChatSchedule {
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
      const minimum = newChat ? MIN_NEW_CHAT_INTERVAL_MINUTES : MIN_SCHEDULED_CHAT_INTERVAL_MINUTES;
      const minutes = typeof every === 'number' && unit ? every * (unit === 'hours' ? 60 : 1) : NaN;
      if (!unit || !Number.isInteger(every) || !(minutes >= minimum && minutes <= 7 * 24 * 60)) {
        throw invalid(`An interval must be a whole number of minutes or hours, from ${minimum} minutes${newChat ? ' (a new chat each run)' : ''} to 7 days.`);
      }
      return { kind: 'interval', every: every as number, unit };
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

/** Validates untrusted input into a task's editable fields. `now` bounds a
 * one-off time; pass -Infinity to accept a spent one (edits, stored tasks). */
export function parseScheduledChatTaskInput(body: unknown, now: number): ScheduledChatTaskInput {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const target = (raw.target && typeof raw.target === 'object' ? raw.target : {}) as Record<string, unknown>;
  if (typeof raw.backend !== 'string' || !SCHEDULED_CHAT_BACKENDS.includes(raw.backend)) {
    throw new ScheduledChatTaskError('invalid_scheduled_task', `backend must be one of ${SCHEDULED_CHAT_BACKENDS.join(', ')}.`);
  }
  if (target.kind !== 'new' && target.kind !== 'session') throw new ScheduledChatTaskError('invalid_scheduled_task', 'target.kind must be new or session.');
  const sessionId = target.kind === 'session' ? id(target.sessionId, 'target.sessionId') : null;
  // The legacy default conversation is shared by every client of a project.
  if (sessionId === 'default') throw new ScheduledChatTaskError('invalid_scheduled_task', 'Choose a named chat; the default conversation cannot be scheduled.');
  return {
    name: text(raw.name, 'name', 120).trim(),
    prompt: text(raw.prompt, 'prompt', 20_000, true),
    profile: text(raw.profile, 'profile', 128),
    backend: raw.backend,
    model: raw.model === null || raw.model === undefined || raw.model === '' ? null : text(raw.model, 'model', 200),
    nodeId: raw.nodeId === null || raw.nodeId === undefined || raw.nodeId === '' ? null : id(raw.nodeId, 'nodeId'),
    schedule: parseSchedule(raw.schedule, now, target.kind === 'new'),
    target: sessionId ? { kind: 'session', sessionId } : { kind: 'new' },
    enabled: raw.enabled !== false,
    allowUnattendedTools: raw.allowUnattendedTools === true
  };
}

const OUTCOMES = new Set(['running', 'succeeded', 'cancelled', 'failed', 'skipped']);
const optionalText = (value: unknown) => value === null || typeof value === 'string';

/** A stored task, or null when any part fails validation in this runtime
 * (a hand edit, an older format, a zone this ICU no longer knows). */
function storedTask(value: unknown, now: number): ScheduledChatTask | null {
  try {
    const raw = value as Record<string, unknown>;
    const input = parseScheduledChatTaskInput(raw, -Infinity);
    const runs = raw.runs;
    if (typeof raw.id !== 'string' || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string' || !optionalText(raw.nextRunAt)
      || !Array.isArray(runs) || !runs.every(run => run && typeof run.id === 'string' && typeof run.startedAt === 'string' && OUTCOMES.has(run.outcome)
        && optionalText(run.finishedAt) && optionalText(run.sessionId) && optionalText(run.error))
      || !optionalText(raw.suspendedReason) || !Number.isInteger(raw.consecutiveFailures)
      || !Array.isArray(raw.chats) || !raw.chats.every(chat => typeof chat === 'string')
      || !(raw.chatSeq === null || Number.isInteger(raw.chatSeq))) return null;
    nextScheduledRun(input.schedule, now);
    return { ...input, id: raw.id, createdAt: raw.createdAt, updatedAt: raw.updatedAt, nextRunAt: raw.nextRunAt as string | null,
      suspendedReason: raw.suspendedReason as string | null, consecutiveFailures: raw.consecutiveFailures as number,
      runs: runs as ScheduledChatRun[], chats: raw.chats as string[], chatSeq: raw.chatSeq as number | null };
  } catch {
    return null;
  }
}

/** What the scheduler needs from manager chat; tests substitute it. */
export interface ScheduledChatDeps {
  /** Checks a target and pins what a run must match: the node, and for a
   * continued chat the log position at save time. */
  inspect(input: ScheduledChatTaskInput): Promise<{ nodeId: string | null; chatSeq: number | null }>;
  /** One run. Must stop the turn when `signal` aborts. */
  run(task: ScheduledChatTask, hooks: { onSession: (sessionId: string) => void; signal: AbortSignal }): Promise<{ cancelled: boolean; reason?: string; chatSeq?: number | null }>;
  /** Archives a chat a `new` target opened, reclaiming its worktree. */
  retire(profile: string, sessionId: string): Promise<void>;
}

function storePath(): string {
  return process.env.PARASAUR_SCHEDULED_CHAT_TASKS_PATH || resolve(process.cwd(), 'config/scheduled-chat-tasks.json');
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Takes `<store>.lock`, or says why not. A lock left by a dead process is
 * taken over. ponytail: pid liveness, so a reused pid keeps a stale lock
 * until removed by hand; add a boot id if that ever happens. */
function acquireLock(lock: string): string | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
      const file = openSync(lock, 'wx', 0o600);
      try { writeFileSync(file, String(process.pid)); } finally { closeSync(file); }
      return null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') return `Cannot lock ${lock} (${code ?? 'unknown error'}); scheduled tasks are read-only.`;
      let pid = NaN;
      try { pid = Number(readFileSync(lock, 'utf8')); } catch { /* removed meanwhile */ }
      if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) {
        return `Another Parasaur server (process ${pid}) runs these scheduled tasks; this one does not schedule or change them.`;
      }
      rmSync(lock, { force: true });
    }
  }
  return `Cannot lock ${lock}; scheduled tasks are read-only.`;
}

type RunState = { controller: AbortController; reason: string | null };

export class ScheduledChatTasks {
  private tasks: ScheduledChatTask[] = [];
  private quarantined: unknown[] = [];
  /** Set when this process must not schedule or write: no lock, or a store it could not read. */
  private unavailable: string | null = null;
  private lockHeld = false;
  private readonly running = new Map<string, RunState>();
  /** Backoff after a failed pre-dispatch write; the slot stays due. */
  private readonly writeRetryAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private readonly path: string;
  private readonly deadlineMs: number;

  constructor(private readonly deps: ScheduledChatDeps, options: { now?: () => number; path?: string; deadlineMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.path = options.path ?? storePath();
    this.deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
    this.unavailable = acquireLock(`${this.path}.lock`);
    this.lockHeld = this.unavailable === null;
    this.load();
  }

  private iso(ms: number | null): string | null {
    return ms === null ? null : new Date(ms).toISOString();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) {
        this.unavailable ??= `Cannot read ${this.path} (${(error as NodeJS.ErrnoException).code}); scheduled tasks are read-only until it is readable.`;
        return;
      }
      // Moved aside first, so an empty store never replaces the only copy.
      const preserved = this.lockHeld ? preserveCorruptFile(this.path) : null;
      if (!preserved) this.unavailable ??= `${this.path} is not valid JSON; scheduled tasks are read-only until it is repaired.`;
      console.error(`error: scheduled chat tasks ${this.path} are not valid JSON${preserved ? `; moved them to ${preserved} and started with none` : ''}.`);
      return;
    }
    const store = data as { tasks?: unknown; quarantined?: unknown };
    if (!store || typeof store !== 'object' || !Array.isArray(store.tasks) || !(store.quarantined === undefined || Array.isArray(store.quarantined))) {
      this.unavailable ??= `${this.path} has an unexpected shape; scheduled tasks are read-only until it is repaired.`;
      return;
    }
    this.quarantined = [...(store.quarantined ?? [])];
    for (const entry of store.tasks) {
      const task = storedTask(entry, this.now());
      if (task) this.tasks.push(task); else this.quarantined.push(entry);
    }
    if (this.quarantined.length > (store.quarantined?.length ?? 0)) {
      console.error(`error: ${this.quarantined.length - (store.quarantined?.length ?? 0)} scheduled chat task(s) in ${this.path} are invalid and will not run; they are kept under "quarantined".`);
    }
    // A run cannot outlive the process that started it.
    const finishedAt = this.iso(this.now());
    const recovered = this.tasks.map(task => task.runs.some(run => run.outcome === 'running')
      ? { ...task, runs: task.runs.map(run => run.outcome === 'running' ? { ...run, outcome: 'failed' as const, finishedAt, error: 'The server stopped during this run.' } : run) }
      : task);
    if (recovered.some((task, index) => task !== this.tasks[index])) {
      try { this.commit(recovered); } catch (error) {
        this.tasks = recovered;
        console.error(`error: could not record interrupted scheduled chat runs: ${String(error)}`);
      }
    }
  }

  /** The only way state changes: write first, then adopt. */
  private commit(next: ScheduledChatTask[]): void {
    if (this.unavailable) throw new ScheduledChatTaskError('scheduled_tasks_unavailable', this.unavailable);
    writeFileAtomic(this.path, `${JSON.stringify({ tasks: next, quarantined: this.quarantined }, null, 2)}\n`);
    this.tasks = next;
  }

  private change(id: string, edit: (task: ScheduledChatTask) => ScheduledChatTask | null): ScheduledChatTask | null {
    const index = this.tasks.findIndex(task => task.id === id);
    if (index < 0) throw new ScheduledChatTaskError('scheduled_task_not_found', 'No scheduled task has that id.');
    const changed = edit(this.tasks[index]);
    this.commit(changed ? this.tasks.map((task, at) => at === index ? changed : task) : this.tasks.filter((_task, at) => at !== index));
    return changed;
  }

  private find(id: string): ScheduledChatTask {
    const task = this.tasks.find(item => item.id === id);
    if (!task) throw new ScheduledChatTaskError('scheduled_task_not_found', 'No scheduled task has that id.');
    return task;
  }

  private async target(input: ScheduledChatTaskInput) {
    try {
      return await this.deps.inspect(input);
    } catch (error) {
      if (error instanceof ScheduledChatTargetError) throw new ScheduledChatTaskError('invalid_scheduled_task', error.message);
      throw error;
    }
  }

  list(): ScheduledChatTaskList {
    return {
      tasks: structuredClone(this.tasks), quarantined: this.quarantined.length, unavailable: this.unavailable,
      limits: { maxTasks: MAX_SCHEDULED_CHAT_TASKS, minIntervalMinutes: MIN_SCHEDULED_CHAT_INTERVAL_MINUTES, minNewChatIntervalMinutes: MIN_NEW_CHAT_INTERVAL_MINUTES, backends: [...SCHEDULED_CHAT_BACKENDS] }
    };
  }

  async create(body: unknown): Promise<ScheduledChatTask> {
    if (this.unavailable) throw new ScheduledChatTaskError('scheduled_tasks_unavailable', this.unavailable);
    const input = parseScheduledChatTaskInput(body, this.now());
    const pinned = await this.target(input);
    if (this.tasks.length >= MAX_SCHEDULED_CHAT_TASKS) {
      throw new ScheduledChatTaskError('scheduled_task_limit', `At most ${MAX_SCHEDULED_CHAT_TASKS} scheduled tasks are allowed.`);
    }
    const now = this.now();
    const task: ScheduledChatTask = {
      ...input, nodeId: pinned.nodeId, id: randomUUID(), createdAt: this.iso(now)!, updatedAt: this.iso(now)!,
      nextRunAt: input.enabled ? this.iso(nextScheduledRun(input.schedule, now)) : null,
      suspendedReason: null, consecutiveFailures: 0, runs: [], chats: [], chatSeq: pinned.chatSeq
    };
    this.commit([...this.tasks, task]);
    return structuredClone(task);
  }

  /** Saving is the owner's review: it clears a suspension and re-pins the
   * target. A run already in flight finishes with the settings it started with. */
  async update(id: string, body: unknown): Promise<ScheduledChatTask> {
    if (this.unavailable) throw new ScheduledChatTaskError('scheduled_tasks_unavailable', this.unavailable);
    this.find(id);
    const input = parseScheduledChatTaskInput(body, -Infinity);
    const pinned = await this.target(input);
    const now = this.now();
    return structuredClone(this.change(id, task => ({
      ...task, ...input, nodeId: pinned.nodeId, chatSeq: pinned.chatSeq, updatedAt: this.iso(now)!, suspendedReason: null, consecutiveFailures: 0,
      chats: input.target.kind === 'new' ? task.chats : [],
      nextRunAt: input.enabled ? this.iso(nextScheduledRun(input.schedule, now)) : null
    }))!);
  }

  /** Pausing cancels a run in flight. Resuming schedules from now, so runs
   * missed while paused never fire. */
  setEnabled(id: string, enabled: boolean): ScheduledChatTask {
    const now = this.now();
    const changed = this.change(id, task => ({
      ...task, enabled, updatedAt: this.iso(now)!,
      ...(enabled ? { suspendedReason: null, consecutiveFailures: 0 } : {}),
      nextRunAt: enabled ? this.iso(nextScheduledRun(task.schedule, now)) : null
    }))!;
    if (!enabled) this.stopRun(id, 'The task was paused.');
    return structuredClone(changed);
  }

  remove(id: string): void {
    this.change(id, () => null);
    this.stopRun(id, 'The task was deleted.');
  }

  private stopRun(id: string, reason: string): void {
    const state = this.running.get(id);
    if (!state) return;
    state.reason ??= reason;
    state.controller.abort();
  }

  /** The slot after `now`. An interval keeps its cadence from the due slot
   * unless the slot is a whole interval old (downtime), which collapses. */
  private nextSlot(task: ScheduledChatTask, now: number): number | null {
    if (task.schedule.kind !== 'interval') return nextScheduledRun(task.schedule, now);
    const period = periodMs(task.schedule);
    const slot = task.nextRunAt ? Date.parse(task.nextRunAt) : now;
    return (now - slot < period ? slot : now) + period;
  }

  /** Starts due tasks, staggered and capped. Every task is guarded on its
   * own, so one bad task cannot stop the ones after it. */
  tick(): Promise<void>[] {
    if (this.unavailable) return [];
    const now = this.now();
    const started: Promise<void>[] = [];
    for (const task of this.tasks) {
      try {
        if (!task.enabled || task.nextRunAt === null || Date.parse(task.nextRunAt) > now) continue;
        if ((this.writeRetryAt.get(task.id) ?? 0) > now) continue;
        if (!this.running.has(task.id) && (this.running.size >= MAX_CONCURRENT_RUNS || started.length >= STARTS_PER_TICK)) continue;
        const run = this.fire(task.id, now, this.iso(this.nextSlot(task, now)));
        if (run) started.push(run);
      } catch (error) {
        console.error(`error: scheduled chat task ${task.id} could not start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return started;
  }

  /** Runs a task now without moving its schedule. */
  runNow(id: string): Promise<void> {
    if (this.unavailable) throw new ScheduledChatTaskError('scheduled_tasks_unavailable', this.unavailable);
    const task = this.find(id);
    if (!this.running.has(id) && this.running.size >= MAX_CONCURRENT_RUNS) {
      throw new ScheduledChatTaskError('scheduled_runs_busy', `${MAX_CONCURRENT_RUNS} scheduled runs are already in progress.`);
    }
    const run = this.fire(id, this.now(), task.nextRunAt);
    if (!run) throw new ScheduledChatTaskError('scheduled_task_running', 'This task is still running; the overlapping run was skipped.');
    return run;
  }

  private fire(id: string, now: number, nextRunAt: string | null): Promise<void> | undefined {
    const startedAt = this.iso(now)!;
    const record = (run: ScheduledChatRun) => this.change(id, task => ({ ...task, nextRunAt, runs: [run, ...task.runs].slice(0, RUN_HISTORY) }));
    try {
      if (this.running.has(id)) {
        record({ id: randomUUID(), startedAt, finishedAt: startedAt, outcome: 'skipped', sessionId: null, error: 'The previous run had not finished.' });
        return undefined;
      }
      const task = this.find(id);
      const run: ScheduledChatRun = {
        id: randomUUID(), startedAt, finishedAt: null, outcome: 'running',
        sessionId: task.target.kind === 'session' ? task.target.sessionId : null, error: null
      };
      record(run);
    } catch (error) {
      // Nothing changed on disk or in memory: the slot stays due and is retried.
      this.writeRetryAt.set(id, now + WRITE_RETRY_MS);
      throw error;
    }
    this.writeRetryAt.delete(id);
    const runId = this.find(id).runs[0].id;
    const state: RunState = { controller: new AbortController(), reason: null };
    this.running.set(id, state);
    const deadline = setTimeout(() => {
      state.reason ??= `The run passed its ${Math.round(this.deadlineMs / 60_000)}-minute limit and was cancelled.`;
      state.controller.abort();
    }, this.deadlineMs);
    deadline.unref?.();
    return this.deps.run(structuredClone(this.find(id)), {
      onSession: (sessionId) => this.settle(id, runId, run => ({ ...run, sessionId })),
      signal: state.controller.signal
    }).then(
      (result) => this.finish(id, runId, result.cancelled
        ? { outcome: 'cancelled', error: state.reason ?? result.reason ?? 'The turn was stopped from the chat.' }
        : { outcome: 'succeeded', error: null }, result.chatSeq),
      (error: unknown) => this.finish(id, runId, { outcome: 'failed', error: (error instanceof Error ? error.message : String(error)).slice(0, 500) }, undefined,
        error instanceof ScheduledChatTargetError && error.permanent)
    ).finally(() => {
      clearTimeout(deadline);
      this.running.delete(id);
    });
  }

  /** Records what happened to a run. A fact, not an owner change: when the
   * write fails it is still adopted in memory, and restart repairs the file. */
  private settle(id: string, runId: string, edit: (run: ScheduledChatRun) => ScheduledChatRun, task?: (task: ScheduledChatTask) => ScheduledChatTask): void {
    if (!this.tasks.some(item => item.id === id)) return; // deleted meanwhile
    const apply = (item: ScheduledChatTask) => (task ?? (value => value))({ ...item, runs: item.runs.map(run => run.id === runId ? edit(run) : run) });
    try {
      this.change(id, apply);
    } catch (error) {
      this.tasks = this.tasks.map(item => item.id === id ? apply(item) : item);
      console.error(`error: could not record a scheduled chat run: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private finish(id: string, runId: string, outcome: Pick<ScheduledChatRun, 'outcome' | 'error'>, chatSeq: number | null | undefined, permanent = false): void {
    const now = this.now();
    let retire: string[] = [];
    this.settle(id, runId, run => ({ ...run, ...outcome, finishedAt: this.iso(now) }), task => {
      const sessionId = task.runs.find(run => run.id === runId)?.sessionId;
      const chats = task.target.kind === 'new' && sessionId && !task.chats.includes(sessionId) ? [sessionId, ...task.chats] : task.chats;
      retire = chats.slice(KEPT_CHATS);
      const failures = outcome.outcome === 'succeeded' ? 0 : task.consecutiveFailures + 1;
      const next = { ...task, chats, consecutiveFailures: failures, ...(chatSeq !== undefined ? { chatSeq } : {}) };
      if (permanent) return { ...next, enabled: false, nextRunAt: null, suspendedReason: `Suspended: ${outcome.error} Edit and save the task to repair it.` };
      if (failures >= FAILURES_BEFORE_PAUSE) {
        return { ...next, enabled: false, nextRunAt: null, suspendedReason: `Paused after ${failures} unsuccessful runs in a row. Last: ${outcome.error}` };
      }
      // A failure that may pass (node offline, provider error) retries sooner than the next slot.
      const retry = now + RETRY_BASE_MS * 2 ** (failures - 1);
      if (outcome.outcome === 'failed' && task.enabled && task.nextRunAt && retry < Date.parse(task.nextRunAt)) return { ...next, nextRunAt: this.iso(retry) };
      return next;
    });
    const profile = this.tasks.find(task => task.id === id)?.profile;
    for (const sessionId of profile ? retire : []) {
      void this.deps.retire(profile!, sessionId).then(
        () => this.settle(id, runId, run => run, task => ({ ...task, chats: task.chats.filter(chat => chat !== sessionId) })),
        (error: unknown) => console.error(`error: could not archive scheduled chat ${sessionId}: ${String(error)}`)
      );
    }
  }

  start(): void {
    if (this.timer) return;
    const tick = () => {
      try { this.tick(); } catch (error) { console.error(`error: scheduled chat tick failed: ${String(error)}`); }
    };
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref?.();
    tick();
  }

  /** Stops scheduling and releases the store. Runs in flight are left to the process's own shutdown. */
  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.lockHeld) {
      this.lockHeld = false;
      try { rmSync(`${this.path}.lock`, { force: true }); } catch (error) { console.error(`error: could not release ${this.path}.lock: ${String(error)}`); }
    }
  }
}

/** Mounted behind `requireOwner`. Every change goes through the mutation
 * boundary (audit record, idempotency key); running starts a provider process. */
export function scheduledChatTasksRouter(tasks: ScheduledChatTasks, mutation: ReturnType<typeof mutationSafety>): Router {
  const router = Router();
  router.use(rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }));
  const answer = (status: number, act: (req: Request) => unknown) => async (req: Request, res: Response) => {
    try {
      res.status(status).json((await act(req)) ?? {});
    } catch (error) {
      if (!(error instanceof ScheduledChatTaskError)) {
        console.error(`error: scheduled chat task request failed: ${String(error)}`);
        res.status(500).json({ error: 'scheduled_task_failed', message: 'The scheduled task could not be changed.' });
        return;
      }
      res.status(STATUS[error.code]).json({ error: error.code, message: error.message });
    }
  };
  router.get('/', answer(200, () => tasks.list()));
  router.post('/', mutation('scheduled_chat.create'), answer(201, req => tasks.create(req.body)));
  router.put('/:id', mutation('scheduled_chat.update'), answer(200, req => tasks.update(req.params.id, req.body)));
  router.delete('/:id', mutation('scheduled_chat.delete'), answer(200, req => { tasks.remove(req.params.id); }));
  router.post('/:id/pause', mutation('scheduled_chat.pause'), answer(200, req => tasks.setEnabled(req.params.id, false)));
  router.post('/:id/resume', mutation('scheduled_chat.resume'), answer(200, req => tasks.setEnabled(req.params.id, true)));
  router.post('/:id/run', mutation('scheduled_chat.run'), answer(202, req => { void tasks.runNow(req.params.id); }));
  return router;
}
