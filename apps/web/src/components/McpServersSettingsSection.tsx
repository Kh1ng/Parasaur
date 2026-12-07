import { useEffect, useState } from 'react';
import { Info, Plus, Trash2 } from 'lucide-react';
import type {
  McpDetectedServer, McpProjectOverrideInput, McpServerInput, McpServerView, McpTransportView, ProfileSummary
} from '@git-agent-harness/contracts';
import { MCP_BACKENDS } from '@git-agent-harness/contracts';
import { mcpServersApi } from '../api/client.js';
import { useWsReconnectRefresh } from '../hooks/useWsReconnectRefresh.js';
import { EmptyState } from './ui/EmptyState.js';
import { StatusBadge } from './ui/StatusBadge.js';

/** One secret row: `stored` names a value already on central, which the
 * page never sees; leaving `value` empty keeps it. */
interface SecretDraft { key: string; value: string; stored: boolean }
interface TransportDraft { type: 'stdio' | 'http'; command: string; args: string; url: string; secrets: SecretDraft[] }
interface OverrideDraft { profile: string; mode: 'enable' | 'disable' | 'replace'; transport: TransportDraft }
interface ServerDraft { originalName: string | null; name: string; enabled: boolean; transport: TransportDraft; overrides: OverrideDraft[] }

const BACKEND_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', vibe: 'Vibe', agy: 'AGY' };
const emptyTransport = (): TransportDraft => ({ type: 'stdio', command: '', args: '', url: '', secrets: [] });

function draftTransport(view: McpTransportView): TransportDraft {
  return view.type === 'stdio'
    ? { type: 'stdio', command: view.command, args: view.args.join('\n'), url: '', secrets: view.envKeys.map(key => ({ key, value: '', stored: true })) }
    : { type: 'http', command: '', args: '', url: view.url, secrets: view.headerKeys.map(key => ({ key, value: '', stored: true })) };
}

function transportInput(draft: TransportDraft): McpServerInput['transport'] {
  const secrets = Object.fromEntries(draft.secrets.filter(row => row.key.trim()).map(row => [row.key.trim(), row.stored && !row.value ? null : row.value]));
  return draft.type === 'stdio'
    ? { type: 'stdio', command: draft.command.trim(), args: draft.args.split('\n').filter(arg => arg !== ''), env: secrets }
    : { type: 'http', url: draft.url.trim(), headers: secrets };
}

function draftFromServer(server: McpServerView): ServerDraft {
  return {
    originalName: server.name, name: server.name, enabled: server.enabled, transport: draftTransport(server.transport),
    overrides: Object.entries(server.projectOverrides).map(([profile, override]) => ({
      profile, mode: override.mode, transport: override.mode === 'replace' ? draftTransport(override.transport) : emptyTransport()
    }))
  };
}

function serverInput(draft: ServerDraft): McpServerInput {
  return {
    name: draft.name.trim(), enabled: draft.enabled, transport: transportInput(draft.transport),
    projectOverrides: Object.fromEntries(draft.overrides.filter(row => row.profile).map((row): [string, McpProjectOverrideInput] =>
      [row.profile, row.mode === 'replace' ? { mode: 'replace', transport: transportInput(row.transport) } : { mode: row.mode }]))
  };
}

function summary(transport: McpTransportView): string {
  return transport.type === 'stdio' ? [transport.command, ...transport.args].join(' ') : transport.url;
}

function secretNames(transport: McpTransportView): string[] {
  return transport.type === 'stdio' ? transport.envKeys : transport.headerKeys;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function TransportFields({ draft, onChange, idPrefix }: { draft: TransportDraft; onChange: (draft: TransportDraft) => void; idPrefix: string }) {
  const secretLabel = draft.type === 'stdio' ? 'Environment variables' : 'Headers';
  const setSecret = (index: number, row: Partial<SecretDraft>) =>
    onChange({ ...draft, secrets: draft.secrets.map((current, i) => i === index ? { ...current, ...row } : current) });
  return (
    <div className="space-y-3">
      <fieldset className="flex flex-wrap gap-4 text-xs">
        <legend className="sr-only">Transport</legend>
        {(['stdio', 'http'] as const).map(type => (
          <label key={type} className="inline-flex items-center gap-1.5">
            <input type="radio" name={`${idPrefix}-type`} checked={draft.type === type}
              onChange={() => onChange({ ...draft, type, secrets: draft.type === type ? draft.secrets : [] })} />
            {type === 'stdio' ? 'Command (stdio)' : 'HTTP URL'}
          </label>
        ))}
      </fieldset>
      {draft.type === 'stdio' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 font-medium text-secondary">
            <span>Command</span>
            <input className="input w-full font-mono" value={draft.command} onChange={event => onChange({ ...draft, command: event.target.value })} placeholder="npx" />
          </label>
          <label className="space-y-1 font-medium text-secondary">
            <span>Arguments, one per line</span>
            <textarea className="input min-h-16 w-full resize-y font-mono" value={draft.args} onChange={event => onChange({ ...draft, args: event.target.value })} spellCheck={false} />
          </label>
        </div>
      ) : (
        <label className="block space-y-1 font-medium text-secondary">
          <span>URL</span>
          <input className="input w-full font-mono" type="url" value={draft.url} onChange={event => onChange({ ...draft, url: event.target.value })} placeholder="https://example.com/mcp" />
        </label>
      )}
      <div className="space-y-2">
        <p className="font-medium text-secondary">{secretLabel} <span className="font-normal text-muted">· values are write-only</span></p>
        {draft.secrets.map((row, index) => (
          <div key={index} className="flex flex-wrap items-center gap-2">
            <input className="input w-40 font-mono" aria-label={`${secretLabel} name`} value={row.key} disabled={row.stored}
              onChange={event => setSecret(index, { key: event.target.value })} />
            <input className="input min-w-0 flex-1 font-mono" type="password" autoComplete="off" aria-label={`Value for ${row.key || 'new entry'}`}
              placeholder={row.stored ? 'Set · leave empty to keep' : 'Value'} value={row.value} onChange={event => setSecret(index, { value: event.target.value })} />
            <button type="button" className="btn-secondary px-2 py-1 text-xs" onClick={() => onChange({ ...draft, secrets: draft.secrets.filter((_, i) => i !== index) })}>
              Remove <span className="sr-only">{row.key}</span>
            </button>
          </div>
        ))}
        <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => onChange({ ...draft, secrets: [...draft.secrets, { key: '', value: '', stored: false }] })}>
          Add {draft.type === 'stdio' ? 'variable' : 'header'}
        </button>
      </div>
    </div>
  );
}

/** Owner settings for MCP servers given to Manager Chat agents, plus the
 * servers each agent already has in its own configuration on this node. */
export function McpServersSettingsSection({ configuredProfiles }: { configuredProfiles: ProfileSummary[] }) {
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [detected, setDetected] = useState<{ servers: McpDetectedServer[]; unavailable: { agent: string; reason: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState<ServerDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      setServers((await mcpServersApi.list()).servers);
      setError(null);
    } catch (failure) { setError(message(failure)); }
    // Detection is owner-only and reads this node; its failure leaves the list usable.
    try { setDetected(await mcpServersApi.detected()); } catch { setDetected(null); }
  };
  useEffect(() => { void load(); }, []);
  useWsReconnectRefresh(load);

  const act = async (work: () => Promise<{ servers: McpServerView[] }>, done: string) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      setServers((await work()).servers);
      setNotice(done);
      return true;
    } catch (failure) { setError(message(failure)); return false; }
    finally { setSaving(false); }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const input = serverInput(draft);
    const ok = await act(() => draft.originalName ? mcpServersApi.update(draft.originalName, input) : mcpServersApi.create(input), `Saved ${input.name}.`);
    if (ok) setDraft(null);
  };

  const toggle = (server: McpServerView) => {
    const input = serverInput({ ...draftFromServer(server), enabled: !server.enabled });
    void act(() => mcpServersApi.update(server.name, input), `${server.enabled ? 'Disabled' : 'Enabled'} ${server.name}.`);
  };

  const remove = (server: McpServerView) => {
    if (!window.confirm(`Remove the MCP server ${server.name} and its stored secrets?`)) return;
    void act(() => mcpServersApi.remove(server.name), `Removed ${server.name}.`);
  };

  const managedNames = new Set(servers?.map(server => server.name));
  const profileNames = configuredProfiles.map(profile => profile.name);

  return (
    <section className="card-padded" aria-labelledby="mcp-servers-title">
      <div className="mb-1 flex flex-wrap items-start justify-between gap-3">
        <h3 id="mcp-servers-title" className="text-sm font-semibold text-primary">MCP servers</h3>
        <button type="button" className="btn-secondary inline-flex gap-1.5 px-3 py-1.5 text-xs" disabled={draft !== null}
          onClick={() => setDraft({ originalName: null, name: '', enabled: true, transport: emptyTransport(), overrides: [] })}>
          <Plus size={14} aria-hidden="true" /> Add server
        </button>
      </div>
      <p className="mb-3 text-xs text-muted">
        Given to Claude, Codex and Vibe chats when a session starts. A command runs on the node that runs the chat. Environment and header values are stored on central and are never shown again.
      </p>
      {error && <p role="alert" className="mb-3 text-xs text-critical">{error}</p>}
      {notice && !error && <p role="status" className="mb-3 text-xs text-good">{notice}</p>}

      {draft && (
        <form className="mb-4 space-y-3 rounded-md border border-subtle p-3 text-xs" onSubmit={save} aria-label={draft.originalName ? `Edit ${draft.originalName}` : 'Add MCP server'}>
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1 font-medium text-secondary">
              <span>Name</span>
              <input className="input w-56 font-mono" value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} required pattern="[A-Za-z0-9_-]{1,64}" />
            </label>
            <label className="inline-flex items-center gap-1.5 pb-2">
              <input type="checkbox" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />
              Enabled for all projects
            </label>
          </div>
          <TransportFields idPrefix="server" draft={draft.transport} onChange={transport => setDraft({ ...draft, transport })} />
          <div className="space-y-2 border-t border-subtle pt-3">
            <p className="font-medium text-secondary">Project overrides</p>
            {draft.overrides.map((row, index) => {
              const update = (next: Partial<OverrideDraft>) => setDraft({ ...draft, overrides: draft.overrides.map((current, i) => i === index ? { ...current, ...next } : current) });
              return (
                <div key={index} className="space-y-2 rounded-md border border-subtle p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <select className="input" aria-label="Project" value={row.profile} onChange={event => update({ profile: event.target.value })}>
                      <option value="">Choose a project</option>
                      {[...new Set([...profileNames, row.profile].filter(Boolean))].map(name => <option key={name} value={name}>{name}</option>)}
                    </select>
                    <select className="input" aria-label={`Override for ${row.profile || 'project'}`} value={row.mode} onChange={event => update({ mode: event.target.value as OverrideDraft['mode'] })}>
                      <option value="enable">Enable</option>
                      <option value="disable">Disable</option>
                      <option value="replace">Replace transport</option>
                    </select>
                    <button type="button" className="btn-secondary px-2 py-1" onClick={() => setDraft({ ...draft, overrides: draft.overrides.filter((_, i) => i !== index) })}>
                      Remove override
                    </button>
                  </div>
                  {row.mode === 'replace' && <TransportFields idPrefix={`override-${index}`} draft={row.transport} onChange={transport => update({ transport })} />}
                </div>
              );
            })}
            <button type="button" className="btn-secondary px-2.5 py-1" onClick={() => setDraft({ ...draft, overrides: [...draft.overrides, { profile: '', mode: 'enable', transport: emptyTransport() }] })}>
              Add project override
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Save server'}</button>
            <button type="button" className="btn-secondary" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
          </div>
        </form>
      )}

      {servers === null ? (
        !error && <p className="text-xs text-muted">Loading…</p>
      ) : servers.length === 0 ? (
        <EmptyState icon={Info} title="No MCP servers" description="Add one, or import a server an agent on this node already uses." />
      ) : (
        <ul className="divide-y divide-subtle rounded-md border border-subtle">
          {servers.map(server => {
            const blocked = MCP_BACKENDS.filter(backend => server.unsupported[backend]);
            const overrides = Object.entries(server.projectOverrides);
            return (
              <li key={server.name} className="p-3 text-xs">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-primary">{server.name}</span>
                      <StatusBadge tone={server.enabled ? 'good' : 'unknown'} label={server.enabled ? 'enabled' : 'disabled'} />
                      <span className="text-muted">{server.transport.type === 'stdio' ? 'stdio' : 'HTTP'}</span>
                    </div>
                    <code className="mt-1 block break-all font-mono text-muted">{summary(server.transport)}</code>
                    {secretNames(server.transport).length > 0 && (
                      <p className="mt-1 text-muted">{secretNames(server.transport).map(key => `${key}: set`).join(' · ')}</p>
                    )}
                    {overrides.length > 0 && (
                      <p className="mt-1 text-muted">Projects: {overrides.map(([profile, override]) => `${profile} (${override.mode})`).join(', ')}</p>
                    )}
                    {blocked.map(backend => (
                      <p key={backend} className="mt-1 text-serious">Not given to {BACKEND_LABELS[backend]}: {server.unsupported[backend]}</p>
                    ))}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <button type="button" className="btn-secondary px-2.5 py-1" disabled={saving} onClick={() => toggle(server)}>
                      {server.enabled ? 'Disable' : 'Enable'} <span className="sr-only">{server.name}</span>
                    </button>
                    <button type="button" className="btn-secondary px-2.5 py-1" disabled={draft !== null} onClick={() => setDraft(draftFromServer(server))}>
                      Edit <span className="sr-only">{server.name}</span>
                    </button>
                    <button type="button" className="btn-secondary px-2 py-1 text-critical" disabled={saving} onClick={() => remove(server)} aria-label={`Remove ${server.name}`}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <h4 className="mb-1 mt-4 text-xs font-semibold text-primary">Detected in your agents</h4>
      <p className="mb-2 text-xs text-muted">Read-only. Servers in each agent’s own configuration on this node; importing copies the definition and its values without changing the agent’s file.</p>
      {detected === null ? (
        <p className="text-xs text-muted">Detection is unavailable.</p>
      ) : (
        <>
          {detected.unavailable.map(entry => <p key={entry.agent} className="text-xs text-serious">{entry.reason}</p>)}
          {detected.servers.length === 0 ? <p className="text-xs text-muted">No MCP servers found in Claude, Codex, Vibe or AGY configuration.</p> : (
            <ul className="divide-y divide-subtle rounded-md border border-subtle">
              {detected.servers.map(server => (
                <li key={`${server.agent}:${server.name}`} className="flex flex-wrap items-start justify-between gap-3 p-3 text-xs">
                  <div className="min-w-0">
                    <span className="font-medium text-primary">{server.name}</span> <span className="text-muted">· {BACKEND_LABELS[server.agent]}</span>
                    <code className="mt-1 block break-all font-mono text-muted">{summary(server.transport)}</code>
                  </div>
                  <button type="button" className="btn-secondary px-2.5 py-1" disabled={saving || managedNames.has(server.name)}
                    onClick={() => void act(() => mcpServersApi.importDetected(server.agent, server.name), `Imported ${server.name}.`)}>
                    {managedNames.has(server.name) ? 'Managed' : 'Import'} <span className="sr-only">{server.name} from {BACKEND_LABELS[server.agent]}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
