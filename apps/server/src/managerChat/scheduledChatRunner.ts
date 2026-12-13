/**
 * How a scheduled prompt (../scheduledChatTasks.ts) becomes a chat turn. It
 * takes the user's own path (createChatSession, sendManagerChatMessage), so
 * node routing and quota handoff behave as for a person, with these rules:
 * - Every permission request waits for a person, whatever the global mode,
 *   and an unanswered request cancels the whole turn. Unattended tool use is
 *   deliberately out of scope.
 * - The task's backend and model are pinned for routing, preparation and the
 *   provider; the chat's current choice, which a paired device can change, is
 *   ignored. The model must be one the backend offers, or null for a backend
 *   that offers no choice, so nothing falls back to a mutable selection.
 * - A continued chat must still be on the node it was on at save time, and
 *   only recent history replays.
 * - Read-only lookups can stop waiting on abort. In-flight workspace changes
 *   settle before releasing the chat. An aborted run cannot start a turn.
 */

import { randomUUID } from 'node:crypto';
import { SCHEDULED_CHAT_BACKENDS, type ScheduledChatTask, type ScheduledChatTaskInput } from '@git-agent-harness/contracts';
import { chatNodes } from '../chatRouting.js';
import { resolveChatProject } from '../projectCatalog.js';
import { ScheduledChatTargetError, type ScheduledChatDeps } from '../scheduledChatTasks.js';
import { getSession, chatSessionStoreOptions } from './chatSessions.js';
import { archiveChatSessionIf, createChatSession, lastChatSeq, listModelsForBackend, publishChatUpdated, sendManagerChatMessage } from './ManagerChatManager.js';

export const SCHEDULED_PERMISSION_TIMEOUT_MS = 5 * 60_000;
const SCHEDULED_HISTORY_LIMIT = 40;

const refuse = (message: string) => new ScheduledChatTargetError(true, message);
const cancelled = () => new Error('Scheduled run cancelled.');

/** Settles with `work`, or rejects as soon as `signal` aborts. */
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(cancelled());
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function scheduledChatDeps(options: { permissionTimeoutMs?: number; resolveProject?: typeof resolveChatProject } = {}): ScheduledChatDeps {
  const resolveProject = options.resolveProject ?? resolveChatProject;

  /** Missing or invalid targets are permanent; an offline node is not. */
  async function inspect(input: ScheduledChatTaskInput, signal?: AbortSignal): Promise<{ nodeId: string | null }> {
    if (signal?.aborted) throw cancelled();
    if (!SCHEDULED_CHAT_BACKENDS.includes(input.backend)) {
      throw refuse(`Backend '${input.backend}' is not approved to handle scheduled tool permissions.`);
    }
    const project = await abortable(resolveProject(input.profile).catch((error: unknown) => {
      throw refuse(error instanceof Error ? error.message : String(error));
    }), signal);
    if (!project) throw refuse(`Project '${input.profile}' is not in the project catalog.`);
    let nodeId = input.nodeId;
    if (input.target.kind === 'session') {
      const { sessionId } = input.target;
      if (sessionId === 'default') throw refuse('The default conversation cannot be scheduled; choose a named chat.');
      const session = getSession(input.profile, sessionId, chatSessionStoreOptions);
      if (!session) throw refuse(`The chat no longer exists in project '${input.profile}'.`);
      if (session.archivedAt !== null) throw refuse('The chat is archived.');
      // A node choice here would move the chat's workspace on every run.
      if (input.nodeId !== null && input.nodeId !== (session.nodeId ?? null)) throw refuse("A task that continues a chat runs on that chat's own node.");
      nodeId = session.nodeId ?? null;
    } else if (nodeId !== null) {
      const nodes = await abortable(chatNodes(input.profile, input.backend), signal);
      if (!nodes.some(node => node.nodeId === nodeId)) throw refuse(`Node '${nodeId}' is not registered for this project.`);
    }
    // Only a backend with no model choice may run without a model.
    const catalog = await abortable(listModelsForBackend(input.profile, input.backend, nodeId ?? undefined)
      .catch((error: unknown) => { throw new ScheduledChatTargetError(false, `Cannot list ${input.backend} models: ${error instanceof Error ? error.message : String(error)}`); }), signal);
    if (input.model === null && catalog.models.length > 0) throw refuse(`Choose a ${input.backend} model; this backend offers ${catalog.models.length}.`);
    if (input.model !== null && !catalog.models.some(model => model.id === input.model)) throw refuse(`${input.backend} does not offer the model '${input.model}'.`);
    return { nodeId };
  }

  return {
    inspect: (input) => inspect(input),
    async run(task: ScheduledChatTask, hooks) {
      try {
        const current = await inspect({ ...task, nodeId: task.target.kind === 'session' ? null : task.nodeId }, hooks.signal);
        if (current.nodeId !== task.nodeId) throw refuse('The chat moved to another node since the task was saved.');
        hooks.signal.throwIfAborted();
        const sessionId = task.target.kind === 'session'
          ? task.target.sessionId
          : (await createChatSession(task.profile, task.backend, task.model, task.name, undefined, task.nodeId ?? undefined)).id;
        hooks.onSession(sessionId);
        hooks.signal.throwIfAborted();
        let reason: string | undefined;
        const timeoutMs = options.permissionTimeoutMs ?? SCHEDULED_PERMISSION_TIMEOUT_MS;
        const requestId = `scheduled-${randomUUID()}`;
        const result = await sendManagerChatMessage(task.profile, task.prompt, requestId, sessionId, undefined, task.nodeId ?? undefined, {
          scheduled: {
            permissionTimeoutMs: timeoutMs, backend: task.backend, model: task.model, historyLimit: SCHEDULED_HISTORY_LIMIT, signal: hooks.signal,
            ...(task.target.kind === 'session' ? { expectedNodeId: task.nodeId } : {}),
            onPermissionTimeout: () => { reason = 'A permission request went unanswered, so the run was cancelled.'; }
          }
        }).finally(() => publishChatUpdated(task.profile, sessionId, requestId));
        const session = getSession(task.profile, sessionId, chatSessionStoreOptions);
        return { cancelled: result.cancelled, reason, chat: { title: session?.title ?? null, seq: lastChatSeq(task.profile, sessionId) } };
      } catch (error) {
        if (hooks.signal.aborted && !(error instanceof ScheduledChatTargetError)) return { cancelled: true };
        throw error;
      }
    },
    /** Archives only when the chat is exactly as its run left it, checked
     * under the same exclusion as the archive. Otherwise it is the user's now. */
    async retire(profile, chat) {
      const archived = await archiveChatSessionIf(profile, chat.sessionId,
        stored => !!stored && stored.archivedAt === null && stored.title === chat.title && lastChatSeq(profile, chat.sessionId) === chat.seq);
      return archived ? 'archived' : 'kept';
    }
  };
}
