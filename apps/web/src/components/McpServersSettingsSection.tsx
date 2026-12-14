import { useEffect, useState } from 'react';
import { Info, Plus, Trash2 } from 'lucide-react';
import type {
  McpDetectedServer, McpNamedValueInput, McpProjectOverrideInput, McpServerInput, McpServerView, McpTransportView, McpValueInput, ProfileSummary
} from '@git-agent-harness/contracts';
import { MCP_BACKENDS } from '@git-agent-harness/contracts';
import { mcpServersApi } from '../api/client.js';
import { useWsReconnectRefresh } from '../hooks/useWsReconnectRefresh.js';
import { EmptyState } from './ui/EmptyState.js';
import { StatusBadge } from './ui/StatusBadge.js';

/** One value row. `stored` marks a secret already on central, which the page
 * never sees; leaving its value empty keeps it. `touched` stops the
 * credential-name default from overriding the owner's own choice. */
interface ValueDraft { name: string; value: string; secret: boolean; stored: boolean; touched: boolean; previousIndex?: number }
interface TransportDraft {
  type: 'stdio' | 'http';
  command: string; cwd: string; args: ValueDraft[]; env: ValueDraft[];
  /** For a stored URL, the masked form; unchanged means keep the stored URL. */
  url: string; storedUrl: string | null; headers: ValueDraft[];
}
interface OverrideDraft { profile: string; mode: 'enable' | 'disable' | 'replace'; transport: TransportDraft }
interface ServerDraft { originalName: string | null; name: string; enabled: boolean; transport: TransportDraft; overrides: OverrideDraft[] }

const BACKEND_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', vibe: 'Vibe', agy: 'AGY' };
const CREDENTIAL_NAME = /TOKEN|KEY|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|SESSION/i;
const emptyTransport = (): TransportDraft => ({ type: 'stdio', command: '', cwd: '', args: [], env: [], url: '', storedUrl: null, headers: [] });
const rowFrom = (entry: { name?: string; value: string | null; secret: boolean }): ValueDraft =>
  ({ name: entry.name ?? '', value: entry.value ?? '', secret: entry.secret, stored: entry.value === null, touched: true });

function draftTransport(view: McpTransportView): TransportDraft {
  return view.type === 'stdio'
    ? { ...emptyTransport(), command: view.command, cwd: view.cwd ?? '', args: view.args.map((entry, previousIndex) => ({ ...rowFrom(entry), previousIndex })), env: view.env.map(rowFrom) }
    : { ...emptyTransport(), type: 'http', url: view.url, storedUrl: view.url, headers: view.headers.map(rowFrom) };
}

const valueInput = (row: ValueDraft): McpValueInput => ({ value: row.stored && row.secret && row.value === '' ? null : row.value, secret: row.secret });
const namedInput = (rows: ValueDraft[]): McpNamedValueInput[] => rows.filter(row => row.name.trim()).map(row => ({ name: row.name.trim(), ...valueInput(row) }));

function transportInput(draft: TransportDraft): McpServerInput['transport'] {
  return draft.type === 'stdio'
    ? { type: 'stdio', command: draft.command.trim(), args: draft.args.map(row => {
      const input = valueInput(row);
      return input.value === null ? { ...input, previousIndex: row.previousIndex } : input;
    }), env: namedInput(draft.env), cwd: draft.cwd.trim() || null }
    : { type: 'http', url: draft.storedUrl !== null && draft.url === draft.storedUrl ? null : draft.url.trim(), headers: namedInput(draft.headers) };
}

function draftFromServer(server: McpServerView): ServerDraft {
  return {
    originalName: server.name, name: server.name, enabled: server.enabled, transport: draftTransport(server.transport),
    overrides: server.projectOverrides.map(override => ({
      profile: override.profile, mode: override.mode, transport: override.mode === 'replace' ? draftTransport(override.transport) : emptyTransport()
    }))
  };
}

function serverInput(draft: ServerDraft): McpServerInput {
  return {
    name: draft.name.trim(), enabled: draft.enabled, transport: transportInput(draft.transport),
    projectOverrides: draft.overrides.filter(row => row.profile).map((row): McpProjectOverrideInput =>
      row.mode === 'replace' ? { profile: row.profile, mode: 'replace', transport: transportInput(row.transport) } : { profile: row.profile, mode: row.mode })
  };
}

function summary(transport: McpTransportView): string {
  return transport.type === 'stdio'
    ? [transport.command, ...transport.args.map(arg => arg.secret ? '•••' : arg.value ?? '')].join(' ')
    : transport.url;
}

function valueNames(transport: McpTransportView): string[] {
  const rows = transport.type === 'stdio' ? transport.env : transport.headers;
  return rows.map(row => row.secret ? `${row.name}: set` : `${row.name}=${row.value}`);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ValueRows({ label, rows, named, defaultSecret, onChange }: {
  label: string; rows: ValueDraft[]; named: boolean; defaultSecret: (name: string) => boolean; onChange: (rows: ValueDraft[]) => void;
}) {
  const set = (index: number, row: Partial<ValueDraft>) => onChange(rows.map((current, i) => i === index ? { ...current, ...row } : current));
  return (
    <div className="space-y-2">
      <p className="font-medium text-secondary">{label}</p>
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2">
          {named && (
            <input className="input w-40 font-mono" aria-label={`${label} name`} value={row.name} disabled={row.stored}
              onChange={event => set(index, { name: event.target.value, ...(row.touched ? {} : { secret: defaultSecret(event.target.value) }) })} />
          )}
          <input className="input min-w-0 flex-1 font-mono" type={row.secret ? 'password' : 'text'} autoComplete="off"
            aria-label={`Value for ${named ? row.name || 'new entry' : `${label} ${index + 1}`}`}
            placeholder={row.stored ? 'Set · leave empty to keep' : 'Value'} value={row.value} onChange={event => set(index, { value: event.target.value })} />
          <label className="inline-flex items-center gap-1">
            <input type="checkbox" checked={row.secret} onChange={event => set(index, { secret: event.target.checked, touched: true, ...(event.target.checked ? {} : { stored: false }) })} />
            Secret
          </label>
          <button type="button" className="btn-secondary px-2 py-1 text-xs" onClick={() => onChange(rows.filter((_, i) => i !== index))}>
            Remove <span className="sr-only">{row.name || `${label} ${index + 1}`}</span>
          </button>
        </div>
      ))}
      <button type="button" className="btn-secondary px-2.5 py-1 text-xs"
        onClick={() => onChange([...rows, { name: '', value: '', secret: defaultSecret(''), stored: false, touched: false }])}>
        Add {label.toLowerCase().replace(/s$/, '')}
      </button>
    </div>
  );
}

function TransportFields({ draft, onChange, idPrefix }: { draft: TransportDraft; onChange: (draft: TransportDraft) => void; idPrefix: string }) {
  return (
    <div className="space-y-3">
      <fieldset className="flex flex-wrap gap-4 text-xs">
        <legend className="sr-only">Transport</legend>
        {(['stdio', 'http'] as const).map(type => (
          <label key={type} className="inline-flex items-center gap-1.5">
            <input type="radio" name={`${idPrefix}-type`} checked={draft.type === type} onChange={() => onChange({ ...draft, type })} />
            {type === 'stdio' ? 'Command (stdio)' : 'HTTP URL'}
          </label>
        ))}
      </fieldset>
      {draft.type === 'stdio' ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 font-medium text-secondary">
              <span>Command</span>
              <input className="input w-full font-mono" value={draft.command} onChange={event => onChange({ ...draft, command: event.target.value })} placeholder="npx" />
            </label>
            <label className="space-y-1 font-medium text-secondary">
              <span>Working directory <span className="font-normal text-muted">· optional; Claude and Codex cannot use one</span></span>
              <input className="input w-full font-mono" value={draft.cwd} onChange={event => onChange({ ...draft, cwd: event.target.value })} />
            </label>
          </div>
          <ValueRows label="Arguments" rows={draft.args} named={false} defaultSecret={() => false} onChange={args => onChange({ ...draft, args })} />
          <ValueRows label="Environment variables" rows={draft.env} named defaultSecret={name => CREDENTIAL_NAME.test(name)} onChange={env => onChange({ ...draft, env })} />
        </>
      ) : (
        <>
          <label className="block space-y-1 font-medium text-secondary">
            <span>URL <span className="font-normal text-muted">· no username or password; query values are treated as secret</span></span>
            <input className="input w-full font-mono" type="url" value={draft.url} onChange={event => onChange({ ...draft, url: event.target.value })} placeholder="https://example.com/mcp" />
          </label>
          <ValueRows label="Headers" rows={draft.headers} named defaultSecret={() => true} onChange={headers => onChange({ ...draft, headers })} />
        </>
      )}
      <p className="text-muted">Secret values are write-only and need at least 8 characters, so they can be removed from chat output. Changing the command or URL asks for them again.</p>
    </div>
  );
}

/** Owner settings for MCP servers given to Manager Chat agents, plus the
 * servers each agent already has in its own configuration on this machine. */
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
    // Detection reads this machine; its failure leaves the list usable.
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
    if (!window.confirm(`Remove the MCP server ${server.name} and its stored secrets? Idle chats on central that use it restart; chats on workers drop it at their next turn.`)) return;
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
      <div className="mb-3 space-y-1 text-xs text-muted">
        <p>Given to Claude, Codex and Vibe chats when a session starts. A command runs on the machine that runs the chat.</p>
        <p>Servers start only for messages the owner sends. Chats driven by a paired device, a GitLab user, Telegram or an automatic wake get none.</p>
        <p>Workers: servers with secrets are never sent over a plain-HTTP (LAN) link, and a worker on a loopback link without central&rsquo;s credential gets none. A worker older than this release stops the chat with an update notice instead of running without the servers.</p>
      </div>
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
                    <select className="input" aria-label="Project" value={row.profile} onChange={event => update({
                      profile: event.target.value,
                      transport: { ...row.transport, args: row.transport.args.map(arg => ({ ...arg, stored: false })) }
                    })}>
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
        <EmptyState icon={Info} title="No MCP servers" description="Add one, or import a server an agent on this machine already uses." />
      ) : (
        <ul className="divide-y divide-subtle rounded-md border border-subtle">
          {servers.map(server => {
            const blocked = MCP_BACKENDS.filter(backend => server.unsupported[backend]);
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
                    {valueNames(server.transport).length > 0 && <p className="mt-1 break-all text-muted">{valueNames(server.transport).join(' · ')}</p>}
                    {server.projectOverrides.length > 0 && (
                      <p className="mt-1 text-muted">Projects: {server.projectOverrides.map(override => `${override.profile} (${override.mode})`).join(', ')}</p>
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
      <p className="mb-2 text-xs text-muted">Read-only. Servers in each agent&rsquo;s default configuration on central&rsquo;s machine (not per-account instance folders). Import copies the definition you see here, saved disabled, without changing the agent&rsquo;s file. Arguments of 8 or more characters, header values, URL query values and credential-like variables import as secret (shown as •••).</p>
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
                    <span className="font-medium text-primary">{server.name}</span> <span className="text-muted">· {BACKEND_LABELS[server.agent]}{server.enabled ? '' : ' · disabled there'}</span>
                    <code className="mt-1 block break-all font-mono text-muted">{summary(server.transport)}</code>
                    {server.transport.type === 'stdio' && server.transport.cwd && <p className="mt-1 break-all text-muted">Working directory: {server.transport.cwd}</p>}
                    {valueNames(server.transport).length > 0 && <p className="mt-1 break-all text-muted">{valueNames(server.transport).join(' · ')}</p>}
                    {server.notes.map(note => <p key={note} className="mt-1 text-serious">{note}</p>)}
                  </div>
                  <button type="button" className="btn-secondary px-2.5 py-1" disabled={saving || managedNames.has(server.name)}
                    onClick={() => void act(() => mcpServersApi.importDetected(server.agent, server.name, server.digest), `Imported ${server.name} (disabled).`)}>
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
