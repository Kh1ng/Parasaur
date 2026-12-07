/**
 * How a scheduled prompt (../scheduledChatTasks.ts) becomes a chat turn. It
 * takes the user's own path (createChatSession, sendManagerChatMessage), so
 * node routing and quota handoff behave as for a person, with these
 * unattended rules:
 * - Every permission request waits for a person, whatever the global mode,
 *   unless the owner allowed unattended tool use on the task. An unanswered
 *   request cancels the whole turn.
 * - The task's backend and model are pinned; the chat's current choice,
 *   which a paired device can change, is ignored. A continued chat must still
 *   be on the node it was on at save time, and only recent history replays.
 * - With unattended tool use allowed on a continued chat, a run is refused
 *   when anything else wrote to the chat since the task last looked. The chat
 *   log does not record who wrote, so the owner's own messages count too;
 *   saving the task again accepts the chat as it is.
 */

import { randomUUID } from 'node:crypto';
import type { ScheduledChatTask, ScheduledChatTaskInput } from '@git-agent-harness/contracts';
import { runProfileList } from '../gahCli.js';
import { ScheduledChatTargetError, type ScheduledChatDeps } from '../scheduledChatTasks.js';
import { getSession, chatSessionStoreOptions } from './chatSessions.js';
import { archiveChatSession, createChatSession, lastChatSeq, publishChatUpdated, sendManagerChatMessage } from './ManagerChatManager.js';

export const SCHEDULED_PERMISSION_TIMEOUT_MS = 5 * 60_000;
const SCHEDULED_HISTORY_LIMIT = 40;

const refuse = (message: string) => new ScheduledChatTargetError(true, message);

async function inspect(input: ScheduledChatTaskInput): Promise<{ nodeId: string | null; chatSeq: number | null }> {
  if (!(await runProfileList()).some(profile => profile.name === input.profile)) throw refuse(`Project '${input.profile}' is not configured.`);
  if (input.target.kind === 'new') return { nodeId: input.nodeId, chatSeq: null };
  const { sessionId } = input.target;
  if (sessionId === 'default') throw refuse('The default conversation cannot be scheduled; choose a named chat.');
  const session = getSession(input.profile, sessionId, chatSessionStoreOptions);
  if (!session) throw refuse(`The chat no longer exists in project '${input.profile}'.`);
  if (session.archivedAt !== null) throw refuse('The chat is archived.');
  const nodeId = session.nodeId ?? null;
  // A node choice here would move the chat's workspace on every run.
  if (input.nodeId !== null && input.nodeId !== nodeId) throw refuse("A task that continues a chat runs on that chat's own node.");
  return { nodeId, chatSeq: lastChatSeq(input.profile, sessionId) };
}

export function scheduledChatDeps(options: { permissionTimeoutMs?: number } = {}): ScheduledChatDeps {
  return {
    inspect,
    async run(task: ScheduledChatTask, hooks) {
      let sessionId: string;
      if (task.target.kind === 'session') {
        const current = await inspect({ ...task, nodeId: null });
        if (current.nodeId !== task.nodeId) throw refuse('The chat moved to another node since the task was saved.');
        if (task.allowUnattendedTools && current.chatSeq !== task.chatSeq) {
          throw refuse('Something else wrote to this chat since the last scheduled run, so it will not run with unattended tool use.');
        }
        sessionId = task.target.sessionId;
      } else {
        if (hooks.signal.aborted) return { cancelled: true };
        sessionId = (await createChatSession(task.profile, task.backend, task.model, task.name, undefined, task.nodeId ?? undefined)).id;
      }
      hooks.onSession(sessionId);
      let reason: string | undefined;
      const timeoutMs = options.permissionTimeoutMs ?? SCHEDULED_PERMISSION_TIMEOUT_MS;
      const requestId = `scheduled-${randomUUID()}`;
      const { cancelled } = await sendManagerChatMessage(task.profile, task.prompt, requestId, sessionId, undefined, task.nodeId ?? undefined, {
        scheduled: {
          allowUnattendedTools: task.allowUnattendedTools, permissionTimeoutMs: timeoutMs, backend: task.backend, model: task.model,
          historyLimit: SCHEDULED_HISTORY_LIMIT, signal: hooks.signal,
          onPermissionTimeout: () => { reason = 'A permission request went unanswered, so the run was cancelled.'; }
        }
      }).finally(() => publishChatUpdated(task.profile, sessionId, requestId));
      return { cancelled, reason, chatSeq: task.target.kind === 'session' ? lastChatSeq(task.profile, sessionId) : null };
    },
    async retire(profile, sessionId) {
      await archiveChatSession(profile, sessionId);
    }
  };
}
