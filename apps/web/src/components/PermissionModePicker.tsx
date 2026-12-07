import { useEffect, useId, useState } from 'react';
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

/** Composer pill for one chat's permission mode. The server decides who may
 * raise it and enforces the project ceiling; this only offers the choices
 * and says where the chat's backend cannot honour the mode. */
export function PermissionModePicker({ profile, session, remote, disabled = false, onChanged }: {
  profile: string;
  session: ChatSessionSummary;
  /** The chat runs on another machine, which asks for every request. */
  remote: boolean;
  disabled?: boolean;
  onChanged: (session: ChatSessionSummary) => void;
}) {
  const id = useId();
  const [settings, setSettings] = useState<ManagerChatSettingsSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = () => { gahApi.getManagerChatSettings().then(setSettings).catch(() => undefined); };
  useEffect(load, [profile]);
  // The owner may change the policy elsewhere; show what applies now.
  useAutoRefresh(load, 5_000);

  if (!settings) return null;
  const project = settings.projectPermissions && Object.hasOwn(settings.projectPermissions, profile) ? settings.projectPermissions[profile] : undefined;
  const ceiling = settings.policyUnavailable ? 'supervised' : project?.ceiling ?? 'full-access';
  const mode = settings.policyUnavailable ? 'supervised' : effectivePermissionMode(session.permissionMode, project, settings.permissionMode);
  // Supervised applies when the policy is unavailable or the chat is remote,
  // so a backend's own limit for Supervised still applies and is stated.
  const applied = remote ? 'supervised' : mode;
  const note = error ?? notice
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

  return <span className="inline-flex min-w-0 items-center gap-1 text-xs">
    <label htmlFor={id} className="relative inline-flex min-w-0 items-center" title={`Permission mode${session.permissionMode == null ? ' (inherited from the project or global default)' : ''}. Only the owner can raise it; a paired device can only lower it.`}>
      <ShieldCheck size={13} className={`pointer-events-none absolute left-2 ${note ? 'text-warning' : 'text-muted'}`} aria-hidden="true" />
      <select id={id} aria-label="Permission mode" aria-describedby={`${id}-note`} value={mode} disabled={disabled || saving}
        onChange={event => void change(event.target.value as ManagerChatPermissionMode)}
        className="max-w-[11rem] max-sm:min-h-11 max-sm:min-w-11 max-sm:max-w-[6.5rem] min-w-0 truncate rounded-md border border-subtle bg-raised py-2 pl-7 pr-2 text-xs text-secondary hover:bg-overlay/5 disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        {PERMISSION_MODES.map(option => <option key={option} value={option} disabled={permissionModeRank(option) > permissionModeRank(ceiling)}>
          {PERMISSION_MODE_LABELS[option]}{sandboxed(option) ? ' · Codex: sandboxed, not asked' : ''}{permissionModeRank(option) > permissionModeRank(ceiling) ? ' · above project limit' : ''}
        </option>)}
      </select>
    </label>
    <span id={`${id}-note`} role="status" className={note ? 'text-warning' : 'sr-only'}>{note}</span>
  </span>;
}
