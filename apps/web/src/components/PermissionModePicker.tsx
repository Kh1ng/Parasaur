import { useEffect, useId, useState, type ReactNode } from 'react';
import { ShieldCheck } from 'lucide-react';
import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  effectivePermissionMode,
  permissionModeLimitation,
  permissionModeRank,
  type ChatSessionSummary,
  type ManagerChatPermissionMode,
  type ManagerChatSettingsSummary
} from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';
import { useAutoRefresh } from '../hooks/useAutoRefresh.js';

interface PickerProps {
  profile: string;
  /** No pill or note without a session: the default conversation has no
   * chat mode of its own. */
  session: ChatSessionSummary | undefined;
  /** The chat runs on another machine, which asks for every request. */
  remote: boolean;
  disabled?: boolean;
  onChanged: (session: ChatSessionSummary) => void;
}

/** One chat's permission mode as two pieces the composer places apart: the
 * pill sits in the control row; the note (a backend limit, a held policy, an
 * error) is one line under the row that expands on demand, so a long note
 * never pushes the row or the conversation out of a small viewport. The
 * server decides who may raise the mode and enforces the ceiling. */
export function usePermissionModePicker({ profile, session, remote, disabled = false, onChanged }: PickerProps): { control: ReactNode; note: ReactNode } {
  const id = useId();
  const [settings, setSettings] = useState<ManagerChatSettingsSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = () => { gahApi.getManagerChatSettings().then(setSettings).catch(() => undefined); };
  useEffect(load, [profile]);
  // The owner may change the policy elsewhere; show what applies now.
  useAutoRefresh(load, 5_000);

  if (!settings || !session) return { control: null, note: null };
  const project = settings.projectPermissions && Object.hasOwn(settings.projectPermissions, profile) ? settings.projectPermissions[profile] : undefined;
  const ceiling = settings.policyUnavailable ? 'supervised' : project?.ceiling ?? 'full-access';
  const mode = settings.policyUnavailable ? 'supervised' : effectivePermissionMode(session.permissionMode, project, settings.permissionMode);
  // Supervised applies when the policy is unavailable or the chat is remote,
  // so a backend's own limit for Supervised still applies and is stated.
  const applied = remote ? 'supervised' : mode;
  const text = error ?? notice
    ?? ([
      settings.policyUnavailable ? 'The permission policy could not be read, so every chat runs Supervised until the owner reviews it in Settings.' : null,
      remote ? 'This chat runs on another machine, so it runs Supervised.' : null,
      settings.legacyBypassNotice ? 'The old "skip prompts" setting is now Auto; see Settings → Chat.' : null,
      permissionModeLimitation(session.backend, applied)
    ].filter(Boolean).join(' ') || null);
  // Codex cannot ask per edit or command below Full access: say so on each such choice.
  const sandboxed = (option: ManagerChatPermissionMode) => session.backend === 'codex' && option !== 'full-access';

  const change = async (next: ManagerChatPermissionMode) => {
    setSaving(true);
    setError(null);
    try {
      const updated = await gahApi.updateChatSession(profile, session.id, { permissionMode: next });
      setNotice(updated.permissionNotice ?? null);
      onChanged(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const control = <label htmlFor={id} className="relative inline-flex min-w-0 shrink-0 items-center text-xs" title={`Permission mode${session.permissionMode == null ? ' (inherited from the project or global default)' : ''}. Only the owner can raise it; a paired device can only lower it.`}>
    <ShieldCheck size={13} className={`pointer-events-none absolute left-2 ${text ? 'text-warning' : 'text-muted'}`} aria-hidden="true" />
    <select id={id} aria-label="Permission mode" aria-describedby={`${id}-note`} value={mode} disabled={disabled || saving}
      onChange={event => void change(event.target.value as ManagerChatPermissionMode)}
      className="max-w-[11rem] max-sm:min-h-11 max-sm:min-w-11 max-sm:max-w-[5.5rem] min-w-0 truncate rounded-md border border-subtle bg-raised py-2 pl-7 pr-2 text-xs text-secondary hover:bg-overlay/5 disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
      {PERMISSION_MODES.map(option => <option key={option} value={option} disabled={permissionModeRank(option) > permissionModeRank(ceiling)}>
        {PERMISSION_MODE_LABELS[option]}{sandboxed(option) ? ' · Codex: sandboxed, not asked' : ''}{permissionModeRank(option) > permissionModeRank(ceiling) ? ' · above project limit' : ''}
      </option>)}
    </select>
  </label>;
  // Collapsed to one line; open shows the whole note in place.
  const note = text
    ? <details className="group min-w-0 px-3.5 pb-1 text-[11px] text-warning">
        <summary id={`${id}-note`} role="status" className="cursor-pointer truncate group-open:whitespace-normal">{text}</summary>
      </details>
    : <span id={`${id}-note`} role="status" className="sr-only" />;
  return { control, note };
}

/** The pill and its note together, for places without a control row. */
export function PermissionModePicker(props: PickerProps) {
  const { control, note } = usePermissionModePicker(props);
  return <span className="inline-flex min-w-0 flex-col items-start gap-1">{control}{note}</span>;
}
