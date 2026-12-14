/** Worker-side agent execution. Paths come from local profiles, never requests;
 * central owns prompts, permissions, memory, skills, and the conversation log. */
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { ChatTranscriptTurn, HelperRoutePreference, HelperTaskKind, NodeRoleStatus, ProfileSummary } from '@git-agent-harness/contracts';
import { runProfileList, runSubscriptionRoutes, runQuotaFailure } from './gahCli.js';
import { releaseManagerConversation, resolveInstanceAdapter, retireStaleMcpAgents, type ManagerAdapter } from './managerChat/registry.js';
import { archiveSession, chatKey, createSession, getSession, publishWorkspace, refreshWorkspace, resolveSessionCwd, restoreSession, touchSession, updateSession, type ChatSessionStoreOptions } from './managerChat/chatSessions.js';
import { commitGitChanges, getGitReviewState, getGitStatusCached, getReviewChangesForHelper, getSelectedChangesForHelper } from './gitCache.js';
import { findOpenPullRequest, publishPullRequest, updatePullRequest } from './gitPullRequest.js';

import { isUsageLimitError } from './managerChat/acpAdapter.js';
import type { WorkerChatEvent } from './workerChatProtocol.js';
import { chatTitleInput, commitMessageInput, linkedIssueNumbers, prSummaryInput, runHelperTask } from './managerChat/helperTasks.js';
import { fetchLinkedChatIssues } from './managerChat/issueChats.js';
import { validHelperRoute } from './managerChat/settingsStore.js';
import { parseResolvedMcpServers } from './managerChat/mcpServers.js';
import { redactTurnStreams } from './managerChat/redactText.js';
import { localChatAccounts } from './chatAccounts.js';

interface ActiveExecution {
  key: string;
  adapter: ManagerAdapter;
  stopping: boolean;
  startScheduled?: () => void;
  permission?: { id: string; choices: Set<string>; resolve: (choice: string) => void };
  stop: () => void;
}

export function createWorkerChatRouter(deps: {
  node: NodeRoleStatus;
  nodeId: string;
  profiles?: () => Promise<ProfileSummary[]>;
  adapter?: (backend: string, profile?: string, instance?: string | null, scheduled?: boolean) => ManagerAdapter | Promise<ManagerAdapter>;
  sessions?: ChatSessionStoreOptions;
  accounts?: typeof localChatAccounts;
  release?: typeof releaseManagerConversation;
  retireStaleMcp?: typeof retireStaleMcpAgents;
}) {
  const router = Router();
  const active = new Map<string, ActiveExecution>();
  const workspaceOperations = new Set<string>();
  const profiles = deps.profiles ?? runProfileList;
  const retireStale = deps.retireStaleMcp ?? retireStaleMcpAgents;
  const adapterFor = deps.adapter ?? ((backend: string, profile?: string, instance?: string | null, scheduled?: boolean) =>
    resolveInstanceAdapter(profile ?? '', backend, instance, scheduled));
  router.post('/', async (req, res) => {
    if (deps.node.role !== 'worker') return void res.status(409).json({ error: 'Agent execution belongs on a worker.' });
    const body = req.body;
    if (body?.nodeId !== deps.nodeId) return void res.status(409).json({ error: 'Worker identity changed. Register this computer again.' });
    if (!body || typeof body.profile !== 'string' || !body.profile || typeof body.action !== 'string') {
      return void res.status(400).json({ error: 'A profile and worker chat action are required.' });
    }
    const actions = ['capabilities', 'accounts', 'quota-routes', 'quota-failure', 'create', 'prepare', 'handoff', 'archive', 'restore', 'models', 'set-model', 'set-effort', 'commands', 'run', 'prepare-scheduled-turn', 'start-scheduled', 'cancel', 'steer', 'permission', 'git-status', 'git-review', 'git-commit', 'git-publish', 'git-update', 'helper-task'];
    if (!actions.includes(body.action)) return void res.status(400).json({ error: 'Unknown worker chat action.' });
    const scheduled = body.action === 'prepare-scheduled-turn';
    const running = body.action === 'run' || scheduled;
    const sessionId = body.sessionId;
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId))) {
      return void res.status(400).json({ error: 'Invalid chat session identity.' });
    }
    let workspaceKey: string | undefined;
    try {
      const profile = (await profiles()).find(candidate => candidate.name === body.profile);
      if (running && res.destroyed) return;
      if (!profile) return void res.status(404).json({ error: 'This worker does not have that profile.' });
      if (!profile.web_url || body.repo !== profile.repo || body.provider !== profile.provider || body.origin !== new URL(profile.web_url).origin) return void res.status(409).json({ error: 'The worker profile refers to a different repository or provider host.' });
      // Central asks before it sends managed MCP servers, so an older worker
      // (which rejects this action) is refused before any turn starts.
      if (body.action === 'capabilities') return void res.json({ mcp: 1 });
      if (body.action === 'accounts') {
        if (typeof body.backend !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.backend)) return void res.status(400).json({ error: 'Invalid account runner.' });
        return void res.json({ accounts: await (deps.accounts ?? localChatAccounts)(body.profile, body.backend) });
      }
      if (body.action === 'quota-routes' || body.action === 'quota-failure') {
        if (!(body.model == null || (typeof body.model === 'string' && body.model.length <= 256))) return void res.status(400).json({ error: 'Invalid quota model.' });
        if (body.action === 'quota-routes') return void res.json(await runSubscriptionRoutes(body.profile, body.model));
        if (typeof body.backend !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.backend)
          || !(body.backendInstance == null || (typeof body.backendInstance === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(body.backendInstance)))
          || typeof body.message !== 'string' || body.message.length > 64 * 1024) return void res.status(400).json({ error: 'Invalid quota failure.' });
        return void res.json(await runQuotaFailure(body.profile, body.backend, body.backendInstance, body.model, body.message));
      }
      const key = chatKey(body.profile, sessionId);
      if (running || ['create', 'prepare', 'handoff', 'archive', 'restore', 'git-commit', 'git-publish', 'git-update'].includes(body.action)) {
        if (workspaceOperations.has(key) || [...active.values()].some(turn => turn.key === key)) {
          return void res.status(409).json({ error: 'Stop the active turn before changing this worker workspace.' });
        }
        workspaceOperations.add(key);
        workspaceKey = key;
      }
      if (body.action === 'helper-task') {
        const kind = body.kind as HelperTaskKind;
        if (!['chat_title', 'commit_message', 'pr_summary'].includes(kind)
          || typeof body.sourceBackend !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(body.sourceBackend)
          || !(body.sourceBackendInstance === null || (typeof body.sourceBackendInstance === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(body.sourceBackendInstance)))
          || !(body.preference === undefined || (validHelperRoute(body.preference)
            && body.preference.profile === body.profile && body.preference.sourceBackend === body.sourceBackend
            && body.preference.sourceBackendInstance === body.sourceBackendInstance))) {
          return void res.status(400).json({ error: 'Invalid helper task.' });
        }
        let input: string;
        let fallback: { text: string; title?: string; body?: string };
        let skippedFiles: string[] = [];
        if (kind === 'chat_title') {
          if (typeof body.message !== 'string' || typeof body.fallback !== 'string' || body.fallback.length > 64) return void res.status(400).json({ error: 'A first message is required.' });
          input = chatTitleInput(body.message);
          fallback = { text: body.fallback };
        } else {
          let cwd = profile.local_path;
          if (sessionId) {
            const resolved = await resolveSessionCwd(body.profile, sessionId, profile, deps.sessions);
            if (!resolved?.session.worktreePath) return void res.status(403).json({ error: 'Session has no writable checkout.' });
            cwd = resolved.cwd;
          }
          if (kind === 'commit_message') {
            if (!Array.isArray(body.files) || !body.files.every((path: unknown) => typeof path === 'string')) return void res.status(400).json({ error: 'Select changed files.' });
            const selected = getSelectedChangesForHelper(cwd, body.files);
            input = commitMessageInput(selected.files, selected.patch);
            fallback = { text: '' };
            skippedFiles = selected.skippedFiles;
          } else {
            const base = typeof body.base === 'string' ? body.base : undefined;
            const review = await getGitReviewState(cwd, base);
            const changes = getReviewChangesForHelper(cwd, base);
            input = prSummaryInput(
              { ...review, patch: changes.patch },
              await fetchLinkedChatIssues(profile, linkedIssueNumbers(review))
            );
            fallback = { text: '', title: '', body: '' };
            skippedFiles = changes.skippedFiles;
          }
        }
        return void res.json({ ...await runHelperTask({
          profile: body.profile,
          sourceBackend: body.sourceBackend,
          sourceBackendInstance: body.sourceBackendInstance,
          kind,
          input,
          fallback
        }, {
          ...(body.preference ? { preference: body.preference as HelperRoutePreference } : {}),
          adapter: async (_profile, backend, instance) => adapterFor(backend, body.profile, instance)
        }), ...(skippedFiles.length ? { skippedFiles } : {}) });
      }
      if (running && (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.requestId)
        || typeof body.prompt !== 'string' || !Array.isArray(body.history)
        || body.history.length > 2000 || !body.history.every((turn: ChatTranscriptTurn) => turn && ['user', 'assistant', 'system', 'tool'].includes(turn.role) && typeof turn.text === 'string'))) {
        return void res.status(400).json({ error: 'Invalid worker turn.' });
      }
      // A managed server is a command this worker will run. Accept one only
      // with central's credential, never through the local-caller exemption,
      // and check that before reading anything else of the list.
      const fromCentral = res.locals.authPrincipal?.kind === 'owner' && req.headers.authorization?.startsWith('Bearer ') === true;
      if (body.action === 'run' && !fromCentral && ((Array.isArray(body.mcpServers) && body.mcpServers.length > 0)
        || (Array.isArray(body.mcpSecrets) && body.mcpSecrets.length > 0))) {
        return void res.status(403).json({ error: 'Managed MCP servers are accepted only from central over an authenticated link.' });
      }
      let mcp: ReturnType<typeof parseResolvedMcpServers>;
      try { mcp = parseResolvedMcpServers(body.action === 'run' ? body.mcpServers ?? [] : undefined, body.mcpSecrets ?? []); }
      catch { return void res.status(400).json({ error: 'Invalid worker turn.' }); }
      if (['start-scheduled', 'cancel', 'steer', 'permission'].includes(body.action)) {
        const execution = active.get(body.requestId);
        if (!execution || execution.key !== key) return void res.status(409).json({ error: 'No matching worker turn is active.' });
        if (execution.stopping && body.action !== 'cancel') return void res.status(409).json({ error: 'The worker turn is stopping.' });
        if (body.action === 'start-scheduled') {
          if (res.destroyed) return;
          if (!execution.startScheduled) return void res.status(409).json({ error: 'No scheduled turn is waiting to start.' });
          execution.startScheduled();
          execution.startScheduled = undefined;
        } else if (body.action === 'cancel') {
          execution.stop();
          void execution.adapter.cancelTurn(key).catch(() => undefined);
        } else if (body.action === 'steer') {
          if (typeof body.message !== 'string' || !body.message.trim()) return void res.status(400).json({ error: 'A steer message is required.' });
          await execution.adapter.steerTurn(key, body.message);
        } else {
          const pending = execution.permission;
          if (!pending || pending.id !== body.permissionId || (body.optionId !== 'cancelled' && !pending.choices.has(body.optionId))) return void res.status(409).json({ error: 'Permission is no longer available or the choice is invalid.' });
          execution.permission = undefined;
          pending.resolve(body.optionId);
        }
        return void res.json({ success: true });
      }
      if (body.action.startsWith('git-')) {
        let cwd = profile.local_path;
        if (sessionId) {
          const resolved = await resolveSessionCwd(body.profile, sessionId, profile, deps.sessions);
          if (!resolved) return void res.status(404).json({ error: 'Chat session not found' });
          if (!resolved.session.worktreePath) return void res.status(403).json({ error: 'Session is read-only and has no writable checkout' });
          cwd = resolved.cwd;
        }
        if (body.action === 'git-status') return void res.json(await getGitStatusCached(body.profile, cwd, sessionId));
        if (body.action === 'git-review') {
          const state = await getGitReviewState(cwd, typeof body.base === 'string' ? body.base : undefined);
          if (!['github', 'gitlab'].includes(profile.provider)) return void res.status(400).json({ error: 'Unsupported repository provider' });
          return void res.json({
            ...state,
            provider: profile.provider,
            providerLabel: profile.provider === 'gitlab' ? 'merge request' : 'pull request',
            existing: await findOpenPullRequest(profile, cwd, state.branch).catch(() => null)
          });
        }
        if (body.action === 'git-commit') {
          if (typeof body.message !== 'string' || !body.message.trim()
            || (body.files !== undefined && (!Array.isArray(body.files) || !body.files.every((path: unknown) => typeof path === 'string')))) {
            return void res.status(400).json({ error: 'A commit message and valid file selection are required.' });
          }
          return void res.json(await commitGitChanges(body.profile, cwd, body.message.trim(), sessionId, body.files));
        }
        if (body.action === 'git-update') {
          if (!Number.isSafeInteger(body.number) || body.number <= 0 || typeof body.title !== 'string' || !body.title.trim() || typeof body.body !== 'string'
            || (body.draft !== undefined && typeof body.draft !== 'boolean')) {
            return void res.status(400).json({ error: 'A valid pull request update is required.' });
          }
          return void res.json(await updatePullRequest(profile, cwd, { number: body.number, title: body.title.trim(), body: body.body, draft: body.draft }));
        }
        if (typeof body.title !== 'string' || !body.title.trim() || typeof body.body !== 'string'
          || typeof body.base !== 'string' || !body.base.trim() || typeof body.draft !== 'boolean') {
          return void res.status(400).json({ error: 'A reviewed pull request is required.' });
        }
        const review = await getGitReviewState(cwd, body.base);
        if (review.commits.length === 0) return void res.status(409).json({ error: 'No committed changes exist against the selected base.' });
        return void res.json(await publishPullRequest(profile, cwd, { title: body.title.trim(), body: body.body, base: review.base, draft: body.draft }));
      }
      if (body.action === 'handoff') {
        if (!sessionId) return void res.status(400).json({ error: 'A session is required.' });
        return void res.json(await publishWorkspace(body.profile, sessionId, profile, deps.sessions));
      }
      const backend = body.backend;
      if (typeof backend !== 'string') return void res.status(400).json({ error: 'A backend is required.' });
      const backendInstance = body.backendInstance === null || body.backendInstance === undefined ? null : body.backendInstance;
      if (backendInstance !== null && (typeof backendInstance !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(backendInstance))) {
        return void res.status(400).json({ error: 'Invalid backend instance.' });
      }
      const adapter = await adapterFor(backend, body.profile, backendInstance, scheduled);
      if (running && res.destroyed) return;
      if (body.action === 'set-model' || body.action === 'set-effort') {
        const value = body.action === 'set-model' ? body.model : body.reasoningEffort;
        if (typeof value !== 'string' || !value.trim() || value.length > 256) return void res.status(400).json({ error: 'A valid model or reasoning effort is required.' });
        if (body.action === 'set-model') await adapter.setModel({ key, profile: body.profile }, value);
        else await adapter.setReasoningEffort({ key, profile: body.profile }, value);
        return void res.json({ success: true });
      }
      if (body.action === 'models' && body.catalogVersionOnly === true) return void res.json({ version: await adapter.modelCatalogVersion?.() ?? null });
      if (body.action === 'models' && body.catalogSnapshot === true) {
        const snapshot = adapter.listModelsSnapshot
          ? await adapter.listModelsSnapshot({ key, profile: body.profile })
          : { summary: await adapter.listModels({ key, profile: body.profile }), version: await adapter.modelCatalogVersion?.() };
        return void res.json(snapshot);
      }
      if (body.action === 'models') return void res.json(await adapter.listModels({ key, profile: body.profile }));
      if (body.action === 'commands') return void res.json(await adapter.listCommands(key));
      const settings = {
        backend,
        backendInstance,
        model: typeof body.model === 'string' ? body.model : null,
        reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : null,
        ...(typeof body.title === 'string' ? { title: body.title } : {})
      };
      const branch = typeof body.branch === 'string' && /^[A-Za-z0-9._/-]{1,220}$/.test(body.branch)
        && !body.branch.startsWith('-') && !body.branch.includes('..')
        ? body.branch
        : undefined;
      if (body.branch !== undefined && !branch) return void res.status(400).json({ error: 'Invalid chat branch.' });
      if (body.action === 'create') {
        // A worktree-less session (PR chat) runs in the checkout, so it must
        // name the branch it is about.
        if (body.worktree !== undefined && (typeof body.worktree !== 'boolean' || (!body.worktree && !branch))) {
          return void res.status(400).json({ error: 'A worktree-less chat requires a branch.' });
        }
        return void res.status(201).json(await createSession({ profile: body.profile, profileInfo: profile, ...settings, sessionId, branch, worktree: body.worktree !== false }, deps.sessions));
      }
      if (body.action === 'archive') {
        if (!sessionId) return void res.status(400).json({ error: 'A session is required.' });
        if ([...active.values()].some(turn => turn.key === key)) return void res.status(409).json({ error: 'Stop the active turn before archiving its workspace.' });
        await (deps.release ?? releaseManagerConversation)(key);
        return void res.json(await archiveSession(body.profile, sessionId, profile, deps.sessions));
      }
      if (body.action === 'restore') {
        if (!sessionId) return void res.status(400).json({ error: 'A session is required.' });
        return void res.json(await restoreSession(body.profile, sessionId, profile, deps.sessions));
      }
      let cwd = profile.local_path;
      if (sessionId) {
        if (!getSession(body.profile, sessionId, deps.sessions)) {
          await createSession({ profile: body.profile, profileInfo: profile, ...settings, sessionId, branch }, deps.sessions);
        }
        updateSession(body.profile, sessionId, settings, deps.sessions);
        const resolved = await resolveSessionCwd(body.profile, sessionId, profile, deps.sessions);
        if (!resolved) return void res.status(409).json({ error: 'Worker session is unavailable or archived.' });
        cwd = resolved.cwd;
      }
      if (body.action === 'prepare') {
        if (body.syncBranch === true && sessionId) {
          // A failed refresh degrades to the workspace's current state; the
          // turn must still run rather than fail on a dirty or diverged tree.
          try {
            await refreshWorkspace(body.profile, sessionId, profile, deps.sessions);
          } catch (error) {
            console.error(`[chat] workspace refresh failed for ${body.profile}/${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return void res.json({ session: getSession(body.profile, sessionId!, deps.sessions) });
      }
      // A disconnect during an awaited lookup must stop before dispatch.
      if (res.destroyed) return;
      if (active.has(body.requestId) || [...active.values()].some(turn => turn.key === key)) return void res.status(409).json({ error: 'This worker conversation already has an active turn.' });
      let stop!: () => void;
      const stopped = new Promise<never>((_, reject) => { stop = () => reject(new Error('Worker turn stopped.')); });
      const scheduledDispatch = scheduled ? new AbortController() : undefined;
      let startScheduled: (() => void) | undefined;
      const readyToRun = scheduled ? new Promise<void>(resolve => { startScheduled = resolve; }) : Promise.resolve();
      const execution: ActiveExecution = {
        key, adapter, stopping: false, startScheduled,
        stop: () => {
          execution.stopping = true;
          scheduledDispatch?.abort();
          execution.permission?.resolve('cancelled');
          stop();
        }
      };
      active.set(body.requestId, execution);
      res.status(200).set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
      const emit = (event: WorkerChatEvent) => {
        if (res.writableLength > 2_000_000) {
          execution.stop();
          void adapter.cancelTurn(key).catch(() => undefined);
          return;
        }
        if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
      };
      const disconnect = () => {
        if (res.writableEnded) return;
        execution.stop();
        void adapter.cancelTurn(key).catch(() => undefined);
      };
      res.once('close', disconnect);
      const servers = mcp?.servers ?? [];
      // Agents of this project still holding a different list go now (idle)
      // or after their prompt; this conversation compares its own list.
      retireStale({ profile: body.profile, mcpServers: servers, exceptKey: key });
      if (servers.length) emit({ type: 'mcp', count: servers.length });
      // Scrub output here too, before it leaves the worker.
      const redacted = redactTurnStreams<Extract<WorkerChatEvent, { type: 'toolCall' }>['tool']>({
        onChunk: text => emit({ type: 'chunk', text }),
        onToolResult: (name, text) => emit({ type: 'toolResult', name, text }),
        onToolCall: tool => emit({ type: 'toolCall', tool })
      }, mcp?.secrets ?? []);
      try {
        const run = Promise.race([readyToRun, stopped]).then(() => {
          if (execution.stopping || res.destroyed) throw new Error('Worker turn stopped.');
          return adapter.runTurn({ key, profile: body.profile }, {
            prompt: body.prompt, history: body.history, cwd, model: settings.model, reasoningEffort: settings.reasoningEffort,
            scheduledSignal: scheduledDispatch?.signal,
            // Always explicit: a run without servers never inherits an earlier list.
            mcpServers: scheduled ? [] : servers, mcpSecrets: scheduled ? [] : (mcp?.secrets ?? []),
            ...redacted.streams,
            requestPermission: unredacted => new Promise<string>(resolve => {
              const request = redacted.permission(unredacted);
              if (execution.stopping) return resolve('cancelled');
              if (scheduled && execution.permission) return resolve('cancelled');
              execution.permission?.resolve('cancelled');
              const id = randomUUID();
              execution.permission = { id, choices: new Set(request.options.map(option => option.optionId)), resolve };
              emit({ type: 'permission', id, request });
            })
          });
        });
        // A cancellation acknowledgement is not proof the process stopped. Keep
        // the workspace fenced until the adapter's actual execution settles.
        const release = () => { if (active.get(body.requestId) === execution) active.delete(body.requestId); };
        const settled = run.then(result => redacted.finish(result), error => redacted.fail(error));
        void settled.then(release, release);
        const result = await Promise.race([stopped, settled]);
        if (sessionId) touchSession(body.profile, sessionId, deps.sessions);
        emit({ type: 'result', result });
      } catch (error) {
        emit({ type: 'error', error: 'Worker agent failed or the turn was stopped. Check the worker backend readiness.',
          ...(!execution.stopping && isUsageLimitError(error) ? { code: 'usage_limit' as const } : {}) });
      } finally {
        execution.permission?.resolve('cancelled');
        res.off('close', disconnect);
        res.end();
      }
    } catch {
      if (!res.headersSent) res.status(502).json({ error: 'Worker chat operation failed. Check the profile and backend on this worker.' });
    } finally {
      if (workspaceKey) workspaceOperations.delete(workspaceKey);
    }
  });
  return router;
}
