/**
 * Neutral agent task-list parser and progress tracker (#1403).
 *
 * Normalizes Claude `TodoWrite` / task calls, Codex `update_plan`, and ACP
 * `plan` notifications into one provider-independent shape so chat and session
 * views render a consistent progress strip.
 */

export type AgentTaskStatus = 'pending' | 'inProgress' | 'completed';

export interface AgentTaskItem {
  step: string;
  status: AgentTaskStatus;
  /** Elapsed time in milliseconds when observed between inProgress -> completed. */
  durationMs?: number;
  /** Internal timestamp (ms) when the step first entered inProgress. */
  startedAt?: number;
}

const MAX_TASK_ITEMS = 64;
const MAX_STEP_CHARS = 300;

function normalizeStatus(raw: unknown): AgentTaskStatus | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (value === 'completed' || value === 'done' || value === 'finished') return 'completed';
  if (value === 'in_progress' || value === 'inprogress' || value === 'running' || value === 'active') return 'inProgress';
  if (value === 'pending' || value === 'todo' || value === 'not_started' || value === 'queued') return 'pending';
  return null;
}

function normalizeStepText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_STEP_CHARS);
}

function parseEntryArray(items: unknown): AgentTaskItem[] | null {
  if (!Array.isArray(items)) return null;
  const parsed: AgentTaskItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const step = normalizeStepText(record.step ?? record.content ?? record.subject ?? record.title ?? record.activeForm);
    const status = normalizeStatus(record.status);
    if (!step || !status) continue;
    const durationMs = typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) && record.durationMs >= 0
      ? Math.round(record.durationMs)
      : undefined;
    parsed.push(durationMs !== undefined ? { step, status, durationMs } : { step, status });
    if (parsed.length >= MAX_TASK_ITEMS) break;
  }
  return parsed.length > 0 ? parsed : null;
}

/** Parse an ACP `plan` sessionUpdate (`entries: { content, status }[]`). */
export function parseAcpPlanUpdate(update: unknown): AgentTaskItem[] | null {
  if (!update || typeof update !== 'object') return null;
  const record = update as Record<string, unknown>;
  return parseEntryArray(record.entries);
}

/** Parse Claude `TodoWrite`, Codex `update_plan`, or similar structured task
 * tool payloads. Returns null for unrelated tools or unrecognized inputs. */
export function parseToolCallTaskList(
  toolName: string | null | undefined,
  rawInput: unknown
): AgentTaskItem[] | null {
  if (!rawInput || typeof rawInput !== 'object') return null;
  const name = (toolName ?? '').trim().toLowerCase();
  const input = rawInput as Record<string, unknown>;

  if (name === 'todowrite' || name === 'todo_write' || name.endsWith('todowrite')) {
    return parseEntryArray(input.todos);
  }
  if (name === 'update_plan' || name === 'updateplan' || name.endsWith('update_plan')) {
    return parseEntryArray(input.plan ?? input.steps);
  }
  // Fallback when a bridge omits toolName or wraps it as a generic plan tool
  if (!name || name === 'plan' || name === 'tasks') {
    return parseEntryArray(input.todos ?? input.plan);
  }
  return null;
}

/** Merge a new task snapshot onto the previous snapshot so steps preserve
 * `startedAt` and compute `durationMs` when transitioning to `completed`. */
export function mergeTaskListProgress(
  previous: readonly AgentTaskItem[],
  incoming: readonly AgentTaskItem[],
  nowMs: number = Date.now()
): AgentTaskItem[] {
  const prevByStep = new Map<string, AgentTaskItem>();
  for (const item of previous) {
    prevByStep.set(item.step, item);
  }

  return incoming.slice(0, MAX_TASK_ITEMS).map((item) => {
    const prior = prevByStep.get(item.step);
    if (item.status === 'inProgress') {
      const startedAt = prior?.startedAt ?? nowMs;
      return { step: item.step, status: 'inProgress', startedAt };
    }
    if (item.status === 'completed') {
      const durationMs = item.durationMs
        ?? prior?.durationMs
        ?? (prior?.startedAt !== undefined ? Math.max(0, nowMs - prior.startedAt) : undefined);
      return durationMs !== undefined
        ? { step: item.step, status: 'completed', durationMs }
        : { step: item.step, status: 'completed' };
    }
    return { step: item.step, status: 'pending' };
  });
}

/** Strip internal `startedAt` fields before persisting or sending to clients. */
export function publicTaskItems(items: readonly AgentTaskItem[]): Omit<AgentTaskItem, 'startedAt'>[] {
  return items.map(({ step, status, durationMs }) =>
    durationMs !== undefined ? { step, status, durationMs } : { step, status }
  );
}
