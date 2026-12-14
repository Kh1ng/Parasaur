/** A remote agent implements the same adapter as a local agent. Only the
 * registered worker chooses paths and launches processes; central keeps history. */
import { createHash, randomUUID } from 'node:crypto';
import type { RegistryService } from './registryService.js';
import { linkTo } from './workerLink.js';
import type { ManagerAdapter } from './managerChat/registry.js';
import { parseWorkerChatEvent, readWorkerChatReply } from './workerChatProtocol.js';
import type { ProfileSummary } from '@git-agent-harness/contracts';

export function workerChatConnection(registry: RegistryService, nodeId: string, profile: string, project: Pick<ProfileSummary, 'repo' | 'provider' | 'web_url'>) {
  if (!project.web_url) throw new Error('Project provider URL is missing. Refresh its import before using worker chat.');
  const origin = new URL(project.web_url).origin;
  const node = registry.getNode(nodeId);
  if (!node || !node.profiles?.includes(profile)) throw new Error('Worker is not registered for this project.');
  const link = linkTo(node);
  const assertRegistration = () => {
    if (registry.getNode(nodeId) !== node) throw new Error('Worker registration changed. Select the worker again.');
  };
  const post = async (body: Record<string, unknown>, signal: AbortSignal) => {
    assertRegistration();
    const response = await link.fetch('/api/worker-chat', {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, profile, repo: project.repo, provider: project.provider, origin, nodeId })
    });
    assertRegistration();
    if (!response.ok) {
      await response.body?.cancel();
      if (body.action === 'prepare-scheduled-turn' && response.status === 400) {
        throw new Error('Worker rejected scheduled chat. Check its version and task settings.');
      }
      throw new Error(`Worker chat request failed (${response.status}). Check this node's profile and backend readiness.`);
    }
    return response;
  };
  return {
    selectionScope: node,
    async request<T>(body: Record<string, unknown>, signal = AbortSignal.timeout(30_000)): Promise<T> {
      const response = await post(body, signal);
      const result = await readWorkerChatReply(response, { ...body, profile });
      assertRegistration();
      return result as T;
    },
    adapter(backend: string, sessionId?: string, backendInstance?: string | null, scheduled = false): ManagerAdapter {
      let active: { requestId: string; abort: AbortController } | undefined;
      const command = <T>(action: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
        this.request<T>({ action, backend, backendInstance, sessionId, ...extra }, signal);
      return {
        id: backend, displayName: `${backend} on ${node.display_name}`, implemented: true,
        async runTurn(_key, input) {
          if (active) throw new Error('Worker adapter is already serving a turn.');
          input.scheduledSignal?.throwIfAborted();
          const requestId = randomUUID();
          const abort = new AbortController();
          active = { requestId, abort };
          const timeout = setTimeout(() => abort.abort(), 60 * 60_000);
          let confirmationTimeout: ReturnType<typeof setTimeout> | undefined;
          timeout.unref?.();
          const unsubscribe = registry.onChange(() => {
            if (registry.getNode(nodeId) !== node) abort.abort();
          });
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          try {
            // Older workers reject the unknown action before starting an agent.
            const response = await post({ action: scheduled ? 'prepare-scheduled-turn' : 'run', requestId, backend, backendInstance, sessionId, prompt: input.prompt, history: input.history, model: input.model, reasoningEffort: input.reasoningEffort }, abort.signal);
            if (!response.headers.get('content-type')?.startsWith('application/x-ndjson') || !response.body) throw new Error('Worker does not support chat streaming. Update the worker.');
            reader = response.body.getReader();
            if (scheduled) {
              abort.signal.throwIfAborted();
              input.scheduledSignal?.throwIfAborted();
              // Readiness alone cannot start an unattended prompt. Confirm
              // only while central still intends to dispatch it.
              confirmationTimeout = setTimeout(() => {
                abort.abort(new Error('Worker did not confirm scheduled dispatch within 30 seconds.'));
              }, 30_000);
              confirmationTimeout.unref?.();
              void command('start-scheduled', { requestId }, abort.signal)
                .catch(error => abort.abort(error))
                .finally(() => clearTimeout(confirmationTimeout));
            }
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
              const part = await reader.read().catch(error => { throw abort.signal.reason ?? error; });
              buffer += decoder.decode(part.value, { stream: !part.done });
              if (buffer.length > 2_000_000) throw new Error('Worker chat event exceeds the supported size.');
              let end: number;
              while ((end = buffer.indexOf('\n')) >= 0) {
                let value: unknown;
                try { value = JSON.parse(buffer.slice(0, end)); }
                catch { throw new Error('Worker returned an invalid chat event.'); }
                const event = parseWorkerChatEvent(value);
                buffer = buffer.slice(end + 1);
                assertRegistration();
                if (event.type === 'chunk') input.onChunk(event.text);
                else if (event.type === 'toolResult') input.onToolResult(event.name, event.text);
                else if (event.type === 'toolCall') input.onToolCall?.(event.tool);
                else if (event.type === 'permission') {
                  // Keep consuming the stream while the operator decides; Stop must
                  // remain responsive and the worker disconnect must close the turn.
                  void Promise.resolve(input.requestPermission?.(event.request) ?? 'cancelled').then(optionId =>
                    command('permission', { requestId, permissionId: event.id, optionId })
                  ).catch(() => abort.abort());
                } else if (event.type === 'result') return event.result;
                else if (event.type === 'error') throw new Error(event.code === 'usage_limit'
                  ? 'Worker agent usage limit reached.'
                  : 'Worker agent failed or stopped. Check its backend readiness.');
              }
              if (part.done) throw new Error('Worker disconnected before completing the turn.');
            }
          } finally {
            clearTimeout(timeout);
            clearTimeout(confirmationTimeout);
            unsubscribe();
            abort.abort();
            await reader?.cancel().catch(() => undefined);
            active = undefined;
          }
        },
        listCommands: () => command('commands'),
        listModels: () => command('models'),
        listModelsSnapshot: async () => {
          const result = await command<{ summary: Awaited<ReturnType<ManagerAdapter['listModels']>>; version?: string | null; available?: boolean }
            | Awaited<ReturnType<ManagerAdapter['listModels']>>>('models', { catalogSnapshot: true });
          if ('summary' in result) return { summary: result.summary, version: result.version ?? undefined, available: result.available };
          // Older workers do not return snapshots; fingerprint their full catalog summary.
          return { summary: result, version: createHash('sha256').update(JSON.stringify([result.models, result.reasoningEfforts])).digest('hex') };
        },
        modelCatalogVersion: async () => {
          const result = await command<{ version: string | null } | Awaited<ReturnType<ManagerAdapter['listModels']>>>('models', { catalogVersionOnly: true });
          // Older workers return their full summary for this optional query.
          return 'version' in result ? result.version ?? undefined
            : createHash('sha256').update(JSON.stringify([result.models, result.reasoningEfforts])).digest('hex');
        },
        setModel: async (_conversation, model) => { await command('set-model', { model }); },
        setReasoningEffort: async (_conversation, reasoningEffort) => { await command('set-effort', { reasoningEffort }); },
        steerTurn: async (_key, message) => {
          if (!active) throw new Error('No worker turn is active.');
          await command('steer', { requestId: active.requestId, message });
          return { outcome: 'injected' };
        },
        cancelTurn: async () => {
          if (!active) return;
          const turn = active;
          if (scheduled) turn.abort.abort();
          try { await command('cancel', { requestId: turn.requestId }); }
          finally { turn.abort.abort(); }
        }
      };
    }
  };
}
