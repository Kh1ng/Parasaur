import { useEffect, useState } from 'react';
import { Archive, FolderGit2, MessageSquare, Play, Shield, TerminalSquare } from 'lucide-react';
import {
  WORKSPACE_HOOK_POLICIES,
  type WorkspaceHookPolicy,
  type WorkspaceHookRunResult,
  type WorkspaceOverviewResponse
} from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';
import { useUiStore } from '../store/uiStore.js';
import { formatChatName } from '../lib/format.js';

const POLICY_LABELS: Record<WorkspaceHookPolicy, string> = {
  'ask': 'Ask before running',
  'run-by-default': 'Run by default',
  'skip-by-default': 'Skip by default'
};

export interface WorkspacesOverviewPanelProps {
  profile: string;
  onOpenChat?: (profile: string, sessionId: string) => void;
}

/**
 * Orca-style Workspaces overview & declarative hook policy control surface:
 * displays `.parasaur/workspace.yaml` / `orca.yaml` shared paths, scripts,
 * owner-controlled hook execution policy, and every active chat worktree.
 */
export function WorkspacesOverviewPanel({ profile, onOpenChat }: WorkspacesOverviewPanelProps) {
  const openChatSession = useUiStore((s) => s.openChatSession);
  const [overview, setOverview] = useState<WorkspaceOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [policySaving, setPolicySaving] = useState(false);
  const [runningHook, setRunningHook] = useState<string | null>(null);
  const [hookResult, setHookResult] = useState<{ sessionId: string; result: WorkspaceHookRunResult } | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    gahApi.getWorkspacesOverview(profile)
      .then((res) => setOverview(res))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    setHookResult(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile]);

  const changePolicy = async (policy: WorkspaceHookPolicy) => {
    setPolicySaving(true);
    setError(null);
    try {
      await gahApi.setWorkspaceHookPolicy(profile, policy);
      setOverview((prev) => prev ? { ...prev, config: { ...prev.config, policy } } : prev);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPolicySaving(false);
    }
  };

  const runHook = async (sessionId: string, kind: 'setup' | 'archive') => {
    setRunningHook(`${sessionId}:${kind}`);
    setError(null);
    try {
      const result = await gahApi.runWorkspaceHook(profile, sessionId, kind);
      setHookResult({ sessionId, result });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRunningHook(null);
    }
  };

  const archiveWorkspace = async (sessionId: string) => {
    try {
      await gahApi.archiveChatSession(profile, sessionId);
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  if (loading && !overview) return <p className="text-xs text-muted">Loading workspaces…</p>;
  if (error && !overview) return <p role="alert" className="text-xs text-critical">{error}</p>;
  if (!overview) return null;

  const { config, workspaces } = overview;
  const live = workspaces.filter((w) => w.outcome === 'live');

  return (
    <section aria-label="Workspaces overview" data-testid="workspaces-overview" className="space-y-4">
      <div className="card-padded space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-primary">
              <FolderGit2 size={15} className="text-accent" aria-hidden="true" />
              Workspace configuration
            </h3>
            <p className="text-xs text-muted">
              {config.sourceFile
                ? <>Loaded from <span className="font-mono text-secondary">{config.sourceFile}</span></>
                : <>Add <span className="font-mono">.parasaur/workspace.yaml</span> or <span className="font-mono">orca.yaml</span> to declare shared symlinks, lifecycle hooks, and terminal scripts.</>}
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs text-secondary">
            <Shield size={13} className="text-muted" aria-hidden="true" />
            <span>Hook policy</span>
            <select
              aria-label="Workspace hook policy"
              value={config.policy}
              disabled={policySaving}
              onChange={(e) => void changePolicy(e.target.value as WorkspaceHookPolicy)}
              className="rounded-md border border-subtle bg-raised px-2 py-1 text-xs text-primary"
            >
              {WORKSPACE_HOOK_POLICIES.map((p) => (
                <option key={p} value={p}>{POLICY_LABELS[p]}</option>
              ))}
            </select>
          </label>
        </div>

        {(config.shared.length > 0 || config.scripts.length > 0 || config.setup.length > 0) && (
          <div className="flex flex-wrap gap-3 border-t border-subtle pt-2.5 text-xs">
            {config.shared.length > 0 && (
              <div>
                <span className="text-muted">Shared symlinks: </span>
                <span className="font-mono text-primary">{config.shared.join(', ')}</span>
              </div>
            )}
            {config.scripts.length > 0 && (
              <div>
                <span className="text-muted">Scripts: </span>
                <span className="font-mono text-primary">{config.scripts.map((s) => s.name).join(', ')}</span>
              </div>
            )}
            {config.setup.length > 0 && (
              <div>
                <span className="text-muted">Setup hooks: </span>
                <span className="font-mono text-primary">{config.setup.length}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {error && <p role="alert" className="text-xs text-critical">{error}</p>}

      {hookResult && (
        <div role="status" data-testid="workspace-hook-output" className="card-padded space-y-1.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-primary">
              {hookResult.result.kind} hook ({hookResult.result.status}) · {hookResult.sessionId}
            </span>
            <button type="button" onClick={() => setHookResult(null)} className="text-muted hover:text-primary">Dismiss</button>
          </div>
          {hookResult.result.output && (
            <pre className="max-h-40 overflow-auto rounded bg-page p-2 font-mono text-[11px] text-secondary whitespace-pre-wrap">
              {hookResult.result.output}
            </pre>
          )}
        </div>
      )}

      {live.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="table-base">
            <thead>
              <tr>
                <th>Workspace</th>
                <th>Branch</th>
                <th>Changes</th>
                <th>Terminals</th>
                <th className="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {live.map((ws) => (
                <tr key={ws.sessionId}>
                  <td className="font-medium text-primary">
                    {formatChatName({ id: ws.sessionId, title: ws.title })}
                  </td>
                  <td className="font-mono text-xs text-secondary">{ws.branch}</td>
                  <td className="text-xs text-secondary">
                    {ws.dirtyCount === null ? '—' : ws.dirtyCount === 0 ? 'Clean' : `${ws.dirtyCount} dirty`}
                  </td>
                  <td className="text-xs text-secondary">
                    <span className="inline-flex items-center gap-1">
                      <TerminalSquare size={12} aria-hidden="true" />
                      {ws.openTerminals}
                    </span>
                  </td>
                  <td className="text-right">
                    <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          if (onOpenChat) onOpenChat(profile, ws.sessionId);
                          else openChatSession(profile, ws.sessionId);
                        }}
                        className="btn-secondary !px-2 !py-1 text-xs"
                      >
                        <MessageSquare size={12} aria-hidden="true" /> Open
                      </button>
                      {config.setup.length > 0 && (
                        <button
                          type="button"
                          disabled={runningHook !== null}
                          onClick={() => void runHook(ws.sessionId, 'setup')}
                          className="btn-secondary !px-2 !py-1 text-xs"
                        >
                          <Play size={12} aria-hidden="true" /> {runningHook === `${ws.sessionId}:setup` ? 'Running…' : 'Run setup'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void archiveWorkspace(ws.sessionId)}
                        className="btn-secondary !px-2 !py-1 text-xs text-muted hover:text-critical"
                        aria-label={`Archive ${formatChatName({ id: ws.sessionId, title: ws.title })}`}
                      >
                        <Archive size={12} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
