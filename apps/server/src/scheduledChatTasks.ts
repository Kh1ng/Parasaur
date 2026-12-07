/**
 * Owner-defined prompts that the server sends to manager chat on a schedule.
 * A run is a chat turn on the user's own path (managerChat/scheduledChatRunner.ts)
 * in which every permission request waits for a person. Tasks live in one
 * local JSON file, replaced atomically, and memory changes only after the
 * file did. Central has no single-instance guard, so one server process at a
 * time holds `<store>.lock`, checks it before every write, and schedules.
 */

import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { ScheduledChatOwnedChat, ScheduledChatRun, ScheduledChatSchedule, ScheduledChatTask, ScheduledChatTaskInput, ScheduledChatTaskList } from '@git-agent-harness/contracts';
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
/** After the deadline aborts a run, how long it may take to stop before the slot is freed regardless. */
const DEFAULT_SETTLE_GRACE_MS = 30_000;

type ErrorCode = 'invalid_scheduled_task' | 'scheduled_task_not_found' | 'scheduled_task_limit' | 'scheduled_task_running' | 'scheduled_runs_busy' | 'scheduled_task_too_soon' | 'scheduled_tasks_unavailable';
const STATUS: Record<ErrorCode, number> = {
  invalid_scheduled_task: 400, scheduled_task_not_found: 404, scheduled_task_limit: 409, scheduled_task_running: 409,
  scheduled_runs_busy: 409, scheduled_task_too_soon: 409, scheduled_tasks_unavailable: 503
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
 * accepts also passes, unless it is another casing of the name the runtime
 * resolves it to. Abbreviations and offsets never pass. */
function validTimeZone(value: unknown): string {
  zones ??= new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);
  const resolved = (zone: string) => {
    try { return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone; } catch { return null; }
  };
  const known = typeof value === 'string' && (zones.has(value) || (/^[A-Z][A-Za-z_-]*(\/[A-Z0-9][A-Za-z0-9_+-]*)+$/.test(value) && (() => {
    const name = resolved(value);
    return name !== null && (name === value || name.toLowerCase() !== value.toLowerCase());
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
    profile: text(raw.profile, 'profile', 512),
    backend: raw.backend,
    model: raw.model === null || raw.model === undefined || raw.model === '' ? null : text(raw.model, 'model', 200),
    nodeId: raw.nodeId === null || raw.nodeId === undefined || raw.nodeId === '' ? null : id(raw.nodeId, 'nodeId'),
    schedule: parseSchedule(raw.schedule, now, target.kind === 'new'),
    target: sessionId ? { kind: 'session', sessionId } : { kind: 'new' },
    enabled: raw.enabled !== false
  };
}


const OUTCOMES = new Set(['running', 'succeeded', 'cancelled', 'failed', 'skipped']);
const optionalText = (value: unknown) => value === null || typeof value === 'string';
const timestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const optionalTimestamp = (value: unknown) => value === null || timestamp(value);

/** A stored task, or null when any part fails validation in this runtime
 * (a hand edit, an older format, a zone this ICU no longer knows). */
function storedTask(value: unknown, now: number): ScheduledChatTask | null {
  try {
    const raw = value as Record<string, unknown>;
    const input = parseScheduledChatTaskInput(raw, -Infinity);
    const { runs, chats } = raw;
    const retryAt = raw.retryAt ?? null;
    if (typeof raw.id !== 'string' || !timestamp(raw.createdAt) || !timestamp(raw.updatedAt) || !optionalTimestamp(raw.nextRunAt) || !optionalTimestamp(retryAt)
      || !Array.isArray(runs) || !runs.every(run => run && typeof run.id === 'string' && timestamp(run.startedAt) && OUTCOMES.has(run.outcome)
        && optionalTimestamp(run.finishedAt) && optionalText(run.sessionId) && optionalText(run.error))
      || !optionalText(raw.suspendedReason) || !Number.isInteger(raw.consecutiveFailures) || (raw.consecutiveFailures as number) < 0
      || !Array.isArray(chats) || !chats.every(chat => chat && typeof chat.sessionId === 'string' && optionalText(chat.title) && Number.isInteger(chat.seq))) return null;
    nextScheduledRun(input.schedule, now);
    return { ...input, id: raw.id, createdAt: raw.createdAt as string, updatedAt: raw.updatedAt as string, nextRunAt: raw.nextRunAt as string | null,
      retryAt: retryAt as string | null, suspendedReason: raw.suspendedReason as string | null, consecutiveFailures: raw.consecutiveFailures as number,
      runs: runs as ScheduledChatRun[], chats: chats as ScheduledChatOwnedChat[] };
  } catch {
    return null;
  }
}

/** What the scheduler needs from manager chat; tests substitute it. */
export interface ScheduledChatDeps {
  /** Checks a target; returns the node a run must use. */
  inspect(input: ScheduledChatTaskInput): Promise<{ nodeId: string | null }>;
  /** One run. Must stop the turn when `signal` aborts. `chat` is the chat's
   * title and log position when the run ended, for retention. */
  run(task: ScheduledChatTask, hooks: { onSession: (sessionId: string) => void; signal: AbortSignal }): Promise<{ cancelled: boolean; reason?: string; chat?: { title: string | null; seq: number } }>;
  /** Archives a chat a `new` target opened, unless someone renamed or wrote
   * to it since its run: then it is 'kept' and no longer the task's. Throws
   * when it cannot decide now (the chat is busy). */
  retire(profile: string, chat: ScheduledChatOwnedChat): Promise<'archived' | 'kept'>;
}

function storePath(): string {
  return process.env.PARASAUR_SCHEDULED_CHAT_TASKS_PATH || resolve(process.cwd(), 'config/scheduled-chat-tasks.json');
}

interface LockRecord { pid: number; start: string | null; token: string }

/** A process's start time, to tell a holder from a later process reusing its
 * pid. Linux only (field 22 of /proc/<pid>/stat); elsewhere unknown, and an
 * unknown start never makes a live pid's lock stale. */
function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

function holderAlive(record: LockRecord): boolean {
  try { process.kill(record.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  if (record.start === null) return true;
  const start = processStart(record.pid);
  return start === null || start === record.start;
}

function readLock(lock: string): LockRecord | null {
  try {
    const record = JSON.parse(readFileSync(lock, 'utf8')) as LockRecord;
    return Number.isInteger(record.pid) && typeof record.token === 'string' ? record : null;
  } catch {
    return null;
  }
}

/** Takes the lock, or says why not. The lock appears whole (written aside,
 * then hard-linked into place, which fails if one exists). A lock is stale
 * only when its exact process is gone. Stale removal moves the file aside
 * first and puts back a lock that turns out to be fresh; a holder that still
 * loses its lock finds out before its next write. */
function acquireLock(lock: string, token: string): string | null {
  for (let attempt = 0; attempt < 3; attempt++) {
    const temporary = `${lock}.${token}.tmp`;
    try {
      mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify({ pid: process.pid, start: processStart(process.pid), token } satisfies LockRecord), { mode: 0o600 });
      linkSync(temporary, lock);
      return null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') return `Cannot lock ${lock} (${code ?? 'unknown error'}); scheduled tasks are read-only until it can.`;
    } finally {
      try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
    }
    const held = readLock(lock);
    if (!held) return `${lock} is not a lock this server can read. Remove it if no Parasaur server uses this directory.`;
    if (holderAlive(held)) return `Another Parasaur server (process ${held.pid}) runs these scheduled tasks; this one does not schedule or change them.`;
    const aside = `${lock}.stale-${randomUUID()}`;
    try { renameSync(lock, aside); } catch { continue; }
    try {
      if (readLock(aside)?.token !== held.token) linkSync(aside, lock);
    } catch { /* a newer lock is in place; its holder re-checks before writing */ }
    try { rmSync(aside, { force: true }); } catch { /* best effort */ }
  }
  return `Cannot lock ${lock}; scheduled tasks are read-only until it can.`;
}

type RunState = { controller: AbortController; reason: string | null; stop: (reason: string) => void };
type Edit = (task: ScheduledChatTask) => ScheduledChatTask;

/** Bounded history that never drops a live run's row. */
function boundedRuns(runs: ScheduledChatRun[]): ScheduledChatRun[] {
  return [...runs.slice(0, RUN_HISTORY), ...runs.slice(RUN_HISTORY).filter(run => run.outcome === 'running')];
}

export class ScheduledChatTasks {
  private tasks: ScheduledChatTask[] = [];
  private quarantined: unknown[] = [];
  private readonly token = randomUUID();
  private lockProblem: string | null = null;
  private storeProblem: string | null = null;
  private closed = false;
  /** Results and recovery that could not be written yet. Memory never runs
   * ahead of the file: these are retried before each tick. */
  private pending: Array<(tasks: ScheduledChatTask[]) => ScheduledChatTask[]> = [];
  private readonly running = new Map<string, RunState>();
  private readonly retiring = new Set<string>();
  /** Backoff after a failed pre-dispatch write; the slot stays due. */
  private readonly writeRetryAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private readonly path: string;
  private readonly lock: string;
  private readonly deadlineMs: number;
  private readonly settleGraceMs: number;

  constructor(private readonly deps: ScheduledChatDeps, options: { now?: () => number; path?: string; deadlineMs?: number; settleGraceMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.path = options.path ?? storePath();
    this.lock = `${this.path}.lock`;
    this.deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
    this.settleGraceMs = options.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS;
    this.lockProblem = acquireLock(this.lock, this.token);
    this.load();
  }

  private get unavailable(): string | null {
    return this.closed ? 'The scheduler is shut down.' : this.lockProblem ?? this.storeProblem;
  }

  private iso(ms: number | null): string | null {
    return ms === null ? null : new Date(ms).toISOString();
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') this.storeProblem = `Cannot read ${this.path} (${code ?? 'unknown error'}); scheduled tasks are read-only until it is readable.`;
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      // Moved aside first, so an empty store never replaces the only copy.
      const preserved = this.lockProblem === null ? preserveCorruptFile(this.path) : null;
      if (!preserved) this.storeProblem = `${this.path} is not valid JSON; scheduled tasks are read-only until it is repaired.`;
      console.error(`error: scheduled chat tasks ${this.path} are not valid JSON${preserved ? `; moved them to ${preserved} and started with none` : ''}.`);
      return;
    }
    const store = data as { tasks?: unknown; quarantined?: unknown };
    if (!store || typeof store !== 'object' || !Array.isArray(store.tasks) || !(store.quarantined === undefined || Array.isArray(store.quarantined))) {
      this.storeProblem = `${this.path} has an unexpected shape; scheduled tasks are read-only until it is repaired.`;
      return;
    }
    const before = store.quarantined?.length ?? 0;
    this.quarantined = [...(store.quarantined ?? [])];
    for (const entry of store.tasks) {
      const task = storedTask(entry, this.now());
      if (task) this.tasks.push(task); else this.quarantined.push(entry);
    }
    if (this.quarantined.length > before) {
      console.error(`error: ${this.quarantined.length - before} scheduled chat task(s) in ${this.path} are invalid and will not run; they are kept under "quarantined".`);
    }
    // A run cannot outlive the process that started it.
    const interrupted = new Set(this.tasks.flatMap(task => task.runs.filter(run => run.outcome === 'running').map(run => run.id)));
    if (interrupted.size === 0) return;
    const finishedAt = this.iso(this.now());
    this.pending.push(tasks => tasks.map(task => ({
      ...task, runs: task.runs.map(run => interrupted.has(run.id) ? { ...run, outcome: 'failed' as const, finishedAt, error: 'The server stopped during this run.' } : run)
    })));
    this.flushPending();
  }

  /** The only way state changes: check the lock, write, then adopt. */
  private commit(next: ScheduledChatTask[]): void {
    if (!this.unavailable && readLock(this.lock)?.token !== this.token) {
      this.lockProblem = `This server lost its lock on ${this.path}; it no longer schedules or changes these tasks.`;
    }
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

  /** A fact about a run: written now if possible, else kept pending. */
  private record(id: string, edit: Edit): boolean {
    if (!this.tasks.some(task => task.id === id)) return false; // deleted meanwhile
    try {
      this.change(id, edit);
      return true;
    } catch (error) {
      this.pending.push(tasks => tasks.map(task => task.id === id ? edit(task) : task));
      console.error(`error: could not record a scheduled chat run yet: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private flushPending(): boolean {
    if (this.pending.length === 0) return true;
    try {
      this.commit(this.pending.reduce((tasks, edit) => edit(tasks), this.tasks));
    } catch {
      return false;
    }
    this.pending = [];
    for (const task of this.tasks) this.retireExcess(task.id);
    return true;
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
      nextRunAt: input.enabled ? this.iso(nextScheduledRun(input.schedule, now)) : null, retryAt: null,
      suspendedReason: null, consecutiveFailures: 0, runs: [], chats: []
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
      ...task, ...input, nodeId: pinned.nodeId, updatedAt: this.iso(now)!, suspendedReason: null, consecutiveFailures: 0, retryAt: null,
      chats: input.target.kind === 'new' ? task.chats : [],
      nextRunAt: input.enabled ? this.iso(nextScheduledRun(input.schedule, now)) : null
    }))!);
  }

  /** Pausing cancels a run in flight, queued or preparing. Resuming
   * schedules from now, so runs missed while paused never fire. */
  setEnabled(id: string, enabled: boolean): ScheduledChatTask {
    const now = this.now();
    const changed = this.change(id, task => ({
      ...task, enabled, updatedAt: this.iso(now)!, retryAt: null,
      ...(enabled ? { suspendedReason: null, consecutiveFailures: 0 } : {}),
      nextRunAt: enabled ? this.iso(nextScheduledRun(task.schedule, now)) : null
    }))!;
    if (!enabled) this.running.get(id)?.stop('The task was paused.');
    return structuredClone(changed);
  }

  remove(id: string): void {
    this.change(id, () => null);
    this.running.get(id)?.stop('The task was deleted.');
  }

  /** The regular slot after `now`. An interval keeps its cadence from the
   * due slot unless the slot is a whole interval old (downtime), which collapses. */
  private nextSlot(task: ScheduledChatTask, now: number): number | null {
    if (task.schedule.kind !== 'interval') return nextScheduledRun(task.schedule, now);
    const period = periodMs(task.schedule);
    const slot = task.nextRunAt ? Date.parse(task.nextRunAt) : now;
    return (now - slot < period ? slot : now) + period;
  }

  /** A new chat each run opens at most one chat per floor interval, retries included. */
  private floorAt(task: ScheduledChatTask): number {
    if (task.target.kind !== 'new') return -Infinity;
    const last = task.runs.find(run => run.outcome !== 'skipped');
    return last ? Date.parse(last.startedAt) + MIN_NEW_CHAT_INTERVAL_MINUTES * 60_000 : -Infinity;
  }

  /** While retrying, only the retry counts, so the regular slot cannot cut a backoff short. */
  private dueAt(task: ScheduledChatTask): number | null {
    const slot = task.enabled ? task.retryAt ?? task.nextRunAt : null;
    return slot === null ? null : Math.max(Date.parse(slot), this.floorAt(task));
  }

  /** Starts due tasks, staggered and capped. Every task is guarded on its
   * own, so one bad task cannot stop the ones after it. */
  tick(): Promise<void>[] {
    if (this.closed) return [];
    if (this.lockProblem) {
      // The other holder may have gone, or the directory become writable.
      const problem = acquireLock(this.lock, this.token);
      if (problem) { this.lockProblem = problem; return []; }
      this.lockProblem = null;
      this.storeProblem = null;
      this.tasks = [];
      this.quarantined = [];
      this.pending = [];
      this.load();
    }
    if (!this.flushPending() || this.unavailable) return [];
    const now = this.now();
    const started: Promise<void>[] = [];
    for (const task of this.tasks) {
      try {
        const due = this.dueAt(task);
        if (due === null || due > now || (this.writeRetryAt.get(task.id) ?? 0) > now) continue;
        if (!this.running.has(task.id) && (this.running.size >= MAX_CONCURRENT_RUNS || started.length >= STARTS_PER_TICK)) continue;
        const regularDue = task.nextRunAt !== null && Date.parse(task.nextRunAt) <= now;
        const run = this.fire(task.id, now, { nextRunAt: regularDue ? this.iso(this.nextSlot(task, now)) : task.nextRunAt, retryAt: null });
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
    if (!this.running.has(id) && this.floorAt(task) > this.now()) {
      throw new ScheduledChatTaskError('scheduled_task_too_soon', `This task opens a new chat at most every ${MIN_NEW_CHAT_INTERVAL_MINUTES} minutes.`);
    }
    const run = this.fire(id, this.now(), { nextRunAt: task.nextRunAt, retryAt: task.retryAt });
    if (!run) throw new ScheduledChatTaskError('scheduled_task_running', 'This task is still running; the overlapping run was skipped.');
    return run;
  }

  private fire(id: string, now: number, slots: Pick<ScheduledChatTask, 'nextRunAt' | 'retryAt'>): Promise<void> | undefined {
    const startedAt = this.iso(now)!;
    const runId = randomUUID();
    const add = (run: ScheduledChatRun) => this.change(id, task => ({ ...task, ...slots, runs: boundedRuns([run, ...task.runs]) }));
    try {
      if (this.running.has(id)) {
        add({ id: runId, startedAt, finishedAt: startedAt, outcome: 'skipped', sessionId: null, error: 'The previous run had not finished.' });
        return undefined;
      }
      const task = this.find(id);
      add({ id: runId, startedAt, finishedAt: null, outcome: 'running', sessionId: task.target.kind === 'session' ? task.target.sessionId : null, error: null });
    } catch (error) {
      // Nothing changed on disk or in memory: the slot stays due and is retried.
      this.writeRetryAt.set(id, now + WRITE_RETRY_MS);
      throw error;
    }
    this.writeRetryAt.delete(id);
    const controller = new AbortController();
    let freeSlot!: (reason: string) => void;
    const forced = new Promise<string>(resolve => { freeSlot = resolve; });
    const state: RunState = {
      controller, reason: null,
      // Abort, then give the run a bounded time to stop before the slot is freed regardless.
      stop: (reason) => {
        if (controller.signal.aborted) return;
        state.reason ??= reason;
        controller.abort();
        const grace = setTimeout(() => freeSlot(`${state.reason} It did not stop within ${Math.round(this.settleGraceMs / 1000)} s, so its slot was freed.`), this.settleGraceMs);
        grace.unref?.();
      }
    };
    this.running.set(id, state);
    const deadline = setTimeout(() => state.stop(`The run passed its ${Math.max(1, Math.round(this.deadlineMs / 60_000))}-minute limit and was cancelled.`), this.deadlineMs);
    deadline.unref?.();
    const result = this.deps.run(structuredClone(this.find(id)), {
      onSession: (sessionId) => { this.record(id, task => ({ ...task, runs: task.runs.map(run => run.id === runId ? { ...run, sessionId } : run) })); },
      signal: controller.signal
    }).then(
      (outcome) => () => this.finish(id, runId, outcome.cancelled
        ? { outcome: 'cancelled', error: state.reason ?? outcome.reason ?? 'The turn was stopped from the chat.' }
        : { outcome: 'succeeded', error: null }, outcome.chat),
      (error: unknown) => () => this.finish(id, runId, { outcome: 'failed', error: (error instanceof Error ? error.message : String(error)).slice(0, 500) }, undefined,
        error instanceof ScheduledChatTargetError && error.permanent)
    );
    return Promise.race([result, forced.then(error => () => this.finish(id, runId, { outcome: 'cancelled', error }, undefined))])
      .then(settle => settle())
      .finally(() => {
        clearTimeout(deadline);
        this.running.delete(id);
      });
  }

  private finish(id: string, runId: string, outcome: Pick<ScheduledChatRun, 'outcome' | 'error'>, chat: { title: string | null; seq: number } | undefined, permanent = false): void {
    const now = this.now();
    const written = this.record(id, task => {
      const runs = task.runs.map(run => run.id === runId ? { ...run, ...outcome, finishedAt: this.iso(now) } : run);
      const sessionId = runs.find(run => run.id === runId)?.sessionId;
      // A chat opened by a run that did not finish has no marker and is never archived automatically.
      const chats = task.target.kind === 'new' && sessionId && !task.chats.some(item => item.sessionId === sessionId)
        ? [{ sessionId, title: chat?.title ?? null, seq: chat?.seq ?? -1 }, ...task.chats] : task.chats;
      const failures = outcome.outcome === 'succeeded' ? 0 : task.consecutiveFailures + 1;
      const next = { ...task, runs, chats, consecutiveFailures: failures, retryAt: null };
      if (permanent) return { ...next, enabled: false, nextRunAt: null, suspendedReason: `Suspended: ${outcome.error} Edit and save the task to repair it.` };
      if (failures >= FAILURES_BEFORE_PAUSE) {
        return { ...next, enabled: false, nextRunAt: null, suspendedReason: `Paused after ${failures} unsuccessful runs in a row. Last: ${outcome.error}` };
      }
      // A failure that may pass (node offline, provider error) is retried with backoff; the regular slot keeps its cadence.
      if (outcome.outcome === 'failed' && task.enabled) return { ...next, retryAt: this.iso(now + RETRY_BASE_MS * 2 ** (failures - 1)) };
      return next;
    });
    if (written) this.retireExcess(id);
  }

  /** Retention only acts on what is on disk. */
  private retireExcess(id: string): void {
    const task = this.tasks.find(item => item.id === id);
    if (!task || task.target.kind !== 'new') return;
    for (const chat of task.chats.slice(KEPT_CHATS)) {
      if (this.retiring.has(chat.sessionId)) continue;
      this.retiring.add(chat.sessionId);
      void this.deps.retire(task.profile, chat).then(
        () => { this.record(id, item => ({ ...item, chats: item.chats.filter(other => other.sessionId !== chat.sessionId) })); },
        (error: unknown) => console.error(`error: could not archive scheduled chat ${chat.sessionId}: ${String(error)}`)
      ).finally(() => this.retiring.delete(chat.sessionId));
    }
  }

  start(): void {
    if (this.timer || this.closed) return;
    const tick = () => {
      try { this.tick(); } catch (error) { console.error(`error: scheduled chat tick failed: ${String(error)}`); }
    };
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref?.();
    tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Stops scheduling and writing for good, then releases the store. A run
   * still settling cannot write after this; restart records it as failed. */
  close(): void {
    this.stop();
    if (this.closed) return;
    this.closed = true;
    try {
      if (readLock(this.lock)?.token === this.token) rmSync(this.lock, { force: true });
    } catch (error) {
      console.error(`error: could not release ${this.lock}: ${String(error)}`);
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
