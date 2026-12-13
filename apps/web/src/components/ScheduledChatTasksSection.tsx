import { useEffect, useState } from 'react';
import { Info, Loader2 } from 'lucide-react';
import type { ChatNodeInfo, ChatSessionSummary, ProfileSummary, ProjectSummary, ScheduledChatRunOutcome, ScheduledChatSchedule, ScheduledChatTask, ScheduledChatTaskInput, ScheduledChatTaskList } from '@git-agent-harness/contracts';
import { gahApi, scheduledChatTasksApi } from '../api/client.js';
import { useWsReconnectRefresh } from '../hooks/useWsReconnectRefresh.js';
import { useUiStore } from '../store/uiStore.js';
import { EmptyState } from './ui/EmptyState.js';
import { StatusBadge, type StatusTone } from './ui/StatusBadge.js';

const BACKEND_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', vibe: 'Vibe', agy: 'AGY' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const OUTCOME_TONE: Record<ScheduledChatRunOutcome, StatusTone> = { running: 'unknown', succeeded: 'good', cancelled: 'warning', skipped: 'warning', failed: 'critical' };
const inputClass = 'w-full bg-raised border border-subtle rounded-md px-3 py-1.5 text-sm text-primary';
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Run status changes on the server with no push; the list refreshes while it is open. */
const POLL_MS = 10_000;

type Draft = Omit<ScheduledChatTaskInput, 'schedule'> & {
  kind: ScheduledChatSchedule['kind']; at: string; every: number; unit: 'minutes' | 'hours'; time: string; timeZone: string; weekday: number;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `datetime-local` text for an ISO instant, in this browser's zone. */
function localInput(iso: string): string {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function draftFrom(task: ScheduledChatTask | null, profile: string): Draft {
  const schedule = task?.schedule;
  return {
    name: task?.name ?? '', prompt: task?.prompt ?? '', profile: task?.profile ?? profile, backend: task?.backend ?? 'claude',
    model: task?.model ?? null, nodeId: task?.target.kind === 'new' ? task.nodeId : null, target: task?.target ?? { kind: 'new' }, enabled: task?.enabled ?? true,
    kind: schedule?.kind ?? 'daily',
    at: schedule?.kind === 'once' ? localInput(schedule.at) : '',
    every: schedule?.kind === 'interval' ? schedule.every : 1,
    unit: schedule?.kind === 'interval' ? schedule.unit : 'hours',
    time: schedule?.kind === 'daily' || schedule?.kind === 'weekly' ? schedule.time : '09:00',
    timeZone: schedule?.kind === 'daily' || schedule?.kind === 'weekly' ? schedule.timeZone : localZone,
    weekday: schedule?.kind === 'weekly' ? schedule.weekday : 1
  };
}

function inputFrom(draft: Draft): ScheduledChatTaskInput {
  const { kind, at, every, unit, time, timeZone, weekday, ...rest } = draft;
  const schedule: ScheduledChatSchedule = kind === 'once' ? { kind, at: at ? new Date(at).toISOString() : '' }
    : kind === 'interval' ? { kind, every, unit }
    : kind === 'daily' ? { kind, time, timeZone } : { kind, time, timeZone, weekday };
  return { ...rest, model: rest.model?.trim() || null, nodeId: rest.target.kind === 'new' ? rest.nodeId : null, schedule };
}

function describe(schedule: ScheduledChatSchedule): string {
  switch (schedule.kind) {
    case 'once': return `Once, ${new Date(schedule.at).toLocaleString()}`;
    case 'interval': return `Every ${schedule.every} ${schedule.every === 1 ? schedule.unit.slice(0, -1) : schedule.unit}`;
    case 'daily': return `Daily at ${schedule.time} (${schedule.timeZone})`;
    case 'weekly': return `${WEEKDAYS[schedule.weekday]}s at ${schedule.time} (${schedule.timeZone})`;
  }
}

/** Marks a chat that a scheduled task writes to, so anyone using it knows
 * prompts arrive unattended. Only the owner can read tasks; others see nothing. */
export function ScheduledChatBanner({ profile, sessionId }: { profile: string; sessionId: string }) {
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    scheduledChatTasksApi.list().then(({ tasks }) => {
      if (current) setNames((Array.isArray(tasks) ? tasks : []).filter(task => task.profile === profile && (task.target.kind === 'session' ? task.target.sessionId === sessionId : task.chats.some(chat => chat.sessionId === sessionId))).map(task => task.name));
    }, () => { if (current) setNames([]); });
    return () => { current = false; };
  }, [profile, sessionId]);
  if (names.length === 0) return null;
  return <p className="text-xs text-muted" role="note">Scheduled prompts write to this chat: {names.join(', ')}. Manage them in Settings › Scheduled prompts.</p>;
}

/** Owner-defined prompts the server sends to manager chat on a schedule. */
export function ScheduledChatTasksSection({ configuredProfiles, onOpenChat }: { configuredProfiles: ProfileSummary[]; onOpenChat?: () => void }) {
  const openChatSession = useUiStore((state) => state.openChatSession);
  const [list, setList] = useState<ScheduledChatTaskList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<ProjectSummary[]>([]);
  const [editing, setEditing] = useState<ScheduledChatTask | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [nodes, setNodes] = useState<ChatNodeInfo[]>([]);
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);

  const load = async () => {
    try {
      setList(await scheduledChatTasksApi.list());
      setError(null);
    } catch (failure) {
      setError(message(failure));
    }
  };
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, []);
  useWsReconnectRefresh(load);

  useEffect(() => {
    let current = true;
    gahApi.getProjects().then(projects => { if (current && Array.isArray(projects)) setCatalog(projects); }, () => {});
    return () => { current = false; };
  }, []);
  const projectNames = new Map(configuredProfiles.map(project => [project.name, project.display_name || project.name]));
  for (const project of catalog) projectNames.set(project.chat_profile, project.display_name || project.name);

  const profile = draft?.profile;
  const backend = draft?.backend;
  useEffect(() => {
    if (!profile || !backend) return;
    let current = true;
    gahApi.getChatNodes(profile, backend).then(({ nodes }) => { if (current) setNodes(nodes.filter(node => node.chatCapable)); }, () => { if (current) setNodes([]); });
    gahApi.getChatSessions(profile).then(({ sessions }) => { if (current) setSessions(sessions.filter(session => session.archivedAt === null)); }, () => { if (current) setSessions([]); });
    return () => { current = false; };
  }, [profile, backend]);

  const act = async (work: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await work();
    } catch (failure) {
      setActionError(message(failure));
    }
    await load();
  };

  const startEdit = (task: ScheduledChatTask | 'new') => {
    setActionError(null);
    setEditing(task);
    setDraft(draftFrom(task === 'new' ? null : task, projectNames.keys().next().value ?? ''));
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft || !editing) return;
    setSaving(true);
    setActionError(null);
    try {
      if (editing === 'new') await scheduledChatTasksApi.create(inputFrom(draft));
      else await scheduledChatTasksApi.update(editing.id, inputFrom(draft));
      setEditing(null);
      setDraft(null);
      await load();
    } catch (failure) {
      setActionError(message(failure));
    } finally {
      setSaving(false);
    }
  };

  const set = (patch: Partial<Draft>) => setDraft(previous => previous && { ...previous, ...patch });
  const tasks = list?.tasks ?? null;
  const limits = list?.limits;
  const full = !!list && list.tasks.length >= list.limits.maxTasks;
  const readOnly = !!list?.unavailable;
  const minimumMinutes = draft?.target.kind === 'new' ? limits?.minNewChatIntervalMinutes ?? 60 : limits?.minIntervalMinutes ?? 5;

  return (
    <section className="card-padded space-y-4" aria-labelledby="scheduled-tasks-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="scheduled-tasks-title" className="text-sm font-semibold text-primary">Scheduled prompts</h3>
          <p className="text-xs text-muted mt-1">Sends a prompt to manager chat on a schedule, on the backend and model you pick here. Every permission request in a scheduled run waits for you, even when the chat permission mode is Bypass, and a request left unanswered for 5 minutes cancels the run. A run stops after 60 minutes. Five failed or cancelled runs in a row pause the task.</p>
        </div>
        {!editing && <button type="button" className="btn-secondary px-3 py-1.5 text-xs" disabled={full || readOnly || projectNames.size === 0} onClick={() => startEdit('new')}>New scheduled prompt</button>}
      </div>
      {list?.unavailable && <p role="alert" className="text-sm text-critical">{list.unavailable}</p>}
      {!!list?.quarantined && <p role="alert" className="text-sm text-critical">{list.quarantined} stored task{list.quarantined === 1 ? ' is' : 's are'} invalid and will not run. They are kept under "quarantined" in the server's scheduled-chat-tasks.json for repair.</p>}
      {full && <p className="text-xs text-muted">At most {limits?.maxTasks} scheduled prompts. Delete one to add another.</p>}
      {error && <p role="alert" className="text-sm text-critical">{error}</p>}
      {actionError && <p role="alert" className="text-sm text-critical">{actionError}</p>}

      {editing && draft && (
        <form onSubmit={save} className="space-y-3 border border-subtle rounded-md p-3">
          {editing !== 'new' && <p className="text-xs text-muted">A run already in progress finishes with its old settings. Saving clears a suspension; tick Enabled to schedule the task again.</p>}
          <label className="block text-xs text-secondary">Name<input className={inputClass} value={draft.name} maxLength={120} required onChange={(event) => set({ name: event.target.value })} /></label>
          <label className="block text-xs text-secondary">Prompt<textarea className={`${inputClass} min-h-24`} value={draft.prompt} maxLength={20_000} required onChange={(event) => set({ prompt: event.target.value })} /></label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs text-secondary">Project
              <select className={inputClass} value={draft.profile} onChange={(event) => set({ profile: event.target.value, target: { kind: 'new' }, nodeId: null })}>
                {!projectNames.has(draft.profile) && <option value={draft.profile}>{draft.profile}</option>}
                {[...projectNames].map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            <label className="block text-xs text-secondary">Run in
              <select className={inputClass} value={draft.target.kind === 'session' ? draft.target.sessionId : ''} onChange={(event) => set({ target: event.target.value ? { kind: 'session', sessionId: event.target.value } : { kind: 'new' }, nodeId: null })}>
                <option value="">A new chat each run (keeps the last 5)</option>
                {sessions.map(session => <option key={session.id} value={session.id}>Continue: {session.title ?? session.branch}</option>)}
              </select>
            </label>
            <label className="block text-xs text-secondary">Backend
              <select className={inputClass} value={draft.backend} onChange={(event) => set({ backend: event.target.value, nodeId: null })}>
                {(limits?.backends ?? Object.keys(BACKEND_NAMES)).map(id => <option key={id} value={id}>{BACKEND_NAMES[id] ?? id}</option>)}
              </select>
            </label>
            <label className="block text-xs text-secondary">Model ID<input className={inputClass} value={draft.model ?? ''} placeholder="Required if the backend offers models" maxLength={200} onChange={(event) => set({ model: event.target.value })} /></label>
            {draft.target.kind === 'new'
              ? <label className="block text-xs text-secondary">Node
                <select className={inputClass} value={draft.nodeId ?? ''} onChange={(event) => set({ nodeId: event.target.value || null })}>
                  <option value="">Automatic</option>
                  {nodes.map(node => <option key={node.nodeId} value={node.nodeId}>{node.displayName}</option>)}
                </select>
              </label>
              : <p className="text-xs text-muted self-end">Runs on the chat's own node. If the chat moves, the task is suspended until you save it again.</p>}
            <label className="block text-xs text-secondary">Schedule
              <select className={inputClass} value={draft.kind} onChange={(event) => set({ kind: event.target.value as Draft['kind'] })}>
                <option value="once">Once</option>
                <option value="interval">Every N minutes or hours</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
              </select>
            </label>
            {draft.kind === 'once' && <label className="block text-xs text-secondary">At (your time)<input type="datetime-local" className={inputClass} value={draft.at} required onChange={(event) => set({ at: event.target.value })} /></label>}
            {draft.kind === 'interval' && <div className="flex gap-2 items-end">
              <label className="block text-xs text-secondary flex-1">Every<input type="number" min={1} step={1} className={inputClass} value={draft.every} onChange={(event) => set({ every: Number(event.target.value) })} /></label>
              <select aria-label="Interval unit" className={`${inputClass} flex-1`} value={draft.unit} onChange={(event) => set({ unit: event.target.value as Draft['unit'] })}>
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
              </select>
            </div>}
            {(draft.kind === 'daily' || draft.kind === 'weekly') && <>
              {draft.kind === 'weekly' && <label className="block text-xs text-secondary">Day
                <select className={inputClass} value={draft.weekday} onChange={(event) => set({ weekday: Number(event.target.value) })}>
                  {WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
                </select>
              </label>}
              <label className="block text-xs text-secondary">Time<input type="time" className={inputClass} value={draft.time} required onChange={(event) => set({ time: event.target.value })} /></label>
              <label className="block text-xs text-secondary">Time zone (IANA name)<input className={inputClass} value={draft.timeZone} required maxLength={64} placeholder="Europe/London" onChange={(event) => set({ timeZone: event.target.value })} /></label>
            </>}
          </div>
          {draft.kind === 'interval' && <p className="text-xs text-muted">The shortest interval is {minimumMinutes} minutes{draft.target.kind === 'new' ? ', because each run opens a new chat and worktree' : ''}.</p>}
          {draft.target.kind === 'session' && <p className="text-xs text-muted">Each run replays only the chat's recent history.</p>}
          <label className="flex items-center gap-2 text-sm text-primary"><input type="checkbox" checked={draft.enabled} onChange={(event) => set({ enabled: event.target.checked })} />Enabled</label>
          <div className="flex gap-2">
            <button type="submit" className="btn-primary" disabled={saving}>{saving ? <Loader2 size={14} className="animate-spin" aria-label="Saving" /> : 'Save'}</button>
            <button type="button" className="btn-secondary" disabled={saving} onClick={() => { setEditing(null); setDraft(null); }}>Cancel</button>
          </div>
        </form>
      )}

      {tasks === null ? <p role="status" className="text-sm text-muted">{error ? '' : 'Loading scheduled prompts…'}</p>
        : tasks.length === 0 ? <EmptyState icon={Info} title="No scheduled prompts" description="Create one to send a prompt to manager chat on a schedule." />
        : <ul className="space-y-2">
          {tasks.map(task => {
            const last = task.runs[0];
            const running = task.runs.some(run => run.outcome === 'running');
            return (
              <li key={task.id} className="border border-subtle rounded-md p-3 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-primary break-words">{task.name}</span>
                  <span className="flex flex-wrap gap-1">
                    {running && last?.outcome !== 'running' && <StatusBadge tone={OUTCOME_TONE.running} label="running" />}
                    {task.suspendedReason ? <StatusBadge tone="critical" label="Suspended" /> : !task.enabled && <StatusBadge tone="unknown" label="Paused" />}
                  </span>
                </div>
                <p className="text-xs text-secondary">{projectNames.get(task.profile) ?? task.profile} · {BACKEND_NAMES[task.backend] ?? task.backend}{task.model ? ` / ${task.model}` : ''} · {task.target.kind === 'new' ? 'new chat each run' : 'continues one chat'} · {describe(task.schedule)}</p>
                {task.suspendedReason && <p className="text-xs text-critical break-words">{task.suspendedReason}</p>}
                <p className="text-xs text-muted">Next run: {task.nextRunAt ? <time dateTime={task.nextRunAt}>{new Date(task.nextRunAt).toLocaleString()}</time> : 'none'}
                  {task.retryAt && <> · retry after a failure: <time dateTime={task.retryAt}>{new Date(task.retryAt).toLocaleString()}</time></>}</p>
                {last && <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  Last run <time dateTime={last.startedAt}>{new Date(last.startedAt).toLocaleString()}</time>
                  <StatusBadge tone={OUTCOME_TONE[last.outcome]} label={last.outcome} />
                  {last.sessionId && <button type="button" className="text-accent hover:underline" onClick={() => { openChatSession(task.profile, last.sessionId!); onOpenChat?.(); }}>Open chat</button>}
                  {last.error && <span className="text-secondary break-words">{last.error}</span>}
                </div>}
                <div className="flex flex-wrap gap-2 pt-1">
                  <button type="button" className="btn-secondary px-2.5 py-1 text-xs" disabled={readOnly} onClick={() => startEdit(task)}>Edit</button>
                  <button type="button" className="btn-secondary px-2.5 py-1 text-xs" disabled={readOnly} onClick={() => void act(() => scheduledChatTasksApi.setEnabled(task.id, !task.enabled))}>{task.enabled ? (running ? 'Pause and stop the current run' : 'Pause') : 'Resume'}</button>
                  <button type="button" className="btn-secondary px-2.5 py-1 text-xs" disabled={readOnly || running} onClick={() => void act(() => scheduledChatTasksApi.runNow(task.id))}>Run now</button>
                  {confirmDelete === task.id
                    ? <button type="button" className="btn-secondary px-2.5 py-1 text-xs text-critical" onClick={() => { setConfirmDelete(null); void act(() => scheduledChatTasksApi.remove(task.id)); }}>{running ? 'Delete and stop the current run' : 'Confirm delete'}</button>
                    : <button type="button" className="btn-secondary px-2.5 py-1 text-xs" disabled={readOnly} onClick={() => setConfirmDelete(task.id)}>Delete</button>}
                </div>
              </li>
            );
          })}
        </ul>}
    </section>
  );
}
