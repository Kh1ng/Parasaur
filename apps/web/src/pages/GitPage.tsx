import { useEffect, useRef, useState } from 'react';
import { FileDiff, FolderGit2, GitBranch, GitCommit, GitPullRequest, ExternalLink } from 'lucide-react';
import { ExternalAnchor } from '../components/ExternalAnchor';
import { useWsReconnectRefresh } from '../hooks/useWsReconnectRefresh.js';
import { useWebSocket } from '../ws/WebSocketContext.js';
import { useUiStore } from '../store/uiStore.js';
import { useGahStore } from '../store/gahStore.js';
import { gahApi, GahApiError, type GitWorktreeSummary } from '../api/client.js';
import { PageHeader } from '../components/ui/PageHeader.js';
import { EmptyState, LoadingState, ErrorState } from '../components/ui/EmptyState.js';
import { CommitPrDialog } from '../components/CommitPrDialog.js';
import { DiffViewSafe } from '../components/DiffView.js';
import { OpenLocalCheckout } from '../components/OpenLocalCheckout.js';
import { WorkspacesOverviewPanel } from '../components/WorkspacesOverviewPanel.js';
import type { ChatPrSummary, GitDiffResult } from '@git-agent-harness/contracts';

interface GitStatus { branch: string; changes: { status: string; path: string }[]; cwd: string | null; readOnly?: boolean; ownerNodeId: string; ownerNodeName: string }
interface GitLog { commits: { hash: string; short: string; subject: string; author: string; ago: string }[] }
interface GitPrs { prs: ChatPrSummary[]; warning?: string }

type Tab = 'status' | 'worktrees' | 'log' | 'prs';

export function GitPage() {
  const wsProfile = useWebSocket().profile;
  const profileOverride = useUiStore((s) => s.profileOverride);
  const setProfileOverride = useUiStore((s) => s.setProfileOverride);
  const profile = profileOverride ?? wsProfile ?? 'gah';
  const profiles = useGahStore((s) => s.profiles);
  const dashboardStatus = useGahStore((s) => s.status.data);
  const fetchProfiles = useGahStore((s) => s.fetchProfiles);

  const [tab, setTab] = useState<Tab>('status');
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [log, setLog] = useState<GitLog | null>(null);
  const [prs, setPrs] = useState<GitPrs | null>(null);
  const [worktrees, setWorktrees] = useState<GitWorktreeSummary[] | null>(null);
  const [worktreesError, setWorktreesError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewTarget, setReviewTarget] = useState<ChatPrSummary | null>(null);

  // Uncommitted diff for the Status tab, loaded on demand. Keyed to the
  // profile + owning node so switching projects never shows the old patch.
  const [diffOpen, setDiffOpen] = useState(false);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffWhitespace, setDiffWhitespace] = useState(false);
  const diffRequest = useRef(0);
  const ownerNodeId = status?.ownerNodeId;
  useEffect(() => {
    // A project or owning-node switch must not leave the previous checkout's
    // patch visible, and a delayed reply for it must not repopulate it.
    diffRequest.current += 1;
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    setDiffOpen(false);
    setDiffWhitespace(false);
  }, [profile, ownerNodeId]);
  const loadDiff = async (whitespace = diffWhitespace) => {
    const mine = ++diffRequest.current;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const result = await gahApi.getGitDiff(profile, { mode: 'worktree', nodeId: ownerNodeId, whitespace });
      if (mine !== diffRequest.current) return;
      setDiff(result);
    } catch (e) {
      if (mine === diffRequest.current) setDiffError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mine === diffRequest.current) setDiffLoading(false);
    }
  };
  const toggleDiff = () => {
    const next = !diffOpen;
    setDiffOpen(next);
    if (next) void loadDiff();
  };
  const toggleDiffWhitespace = () => {
    const next = !diffWhitespace;
    setDiffWhitespace(next);
    void loadDiff(next);
  };

  // Only the newest load may show its result. The page first asks for a default project name,
  // then for the real one. Without this, the slower reply won: its error stayed on screen beside
  // the right project's data.
  const newestLoad = useRef(0);
  const load = async () => {
    const mine = ++newestLoad.current;
    setLoading(true);
    setError(null);
    try {
      const [s, l, p, w] = await Promise.all([
        gahApi.getGitStatus(profile),
        gahApi.getGitLog(profile, 20),
        gahApi.getGitPrs(profile),
        // A worktree failure only blanks the Worktrees tab; the rest of the page still loads.
        gahApi.getGitWorktrees(profile).catch((e: unknown) => {
          if (e instanceof GahApiError && e.status === 404) return 'This server does not report worktrees yet. Update it to see them here.';
          return e instanceof Error ? e.message : String(e);
        }),
      ]);
      if (mine !== newestLoad.current) return;
      setStatus(s);
      setLog(l);
      setPrs(p);
      setWorktrees(typeof w === 'string' ? null : w.worktrees.filter((worktree) => !worktree.main));
      setWorktreesError(typeof w === 'string' ? w : null);
    } catch (e) {
      if (mine === newestLoad.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mine === newestLoad.current) setLoading(false);
    }
  };

  useEffect(() => { load(); }, [profile]);
  useEffect(() => { fetchProfiles(); }, [fetchProfiles]);
  useWsReconnectRefresh(() => { void load(); void fetchProfiles({ force: true }); });

  const tabs: { id: Tab; label: string }[] = [
    { id: 'status', label: 'Status' },
    { id: 'worktrees', label: worktrees?.length ? `Worktrees (${worktrees.length})` : 'Worktrees' },
    { id: 'log', label: 'Log' },
    { id: 'prs', label: 'Pull Requests' },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Git"
        description={status ? `${status.branch} · ${status.cwd}` : `Profile: ${profile}`}
        onRefresh={load}
        refreshing={loading}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <select
              aria-label="Project"
              value={profile}
              onChange={(event) => setProfileOverride(event.target.value)}
              disabled={profiles.loading && !profiles.data}
              className="rounded-md border border-subtle bg-raised px-3 py-1.5 text-xs text-primary"
            >
              {(profiles.data ?? []).map((candidate) => (
                <option key={candidate.name} value={candidate.name}>
                  {candidate.display_name || candidate.name}
                </option>
              ))}
            </select>
            {status && <OpenLocalCheckout profile={profile} nodeId={status.ownerNodeId} nodeName={status.ownerNodeName} />}
            <button type="button" className="btn-primary text-xs" onClick={() => { setReviewTarget(null); setReviewOpen(true); }}>Commit / PR</button>
            <div className="flex overflow-hidden rounded-md border border-subtle text-xs">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`px-3 py-1.5 ${tab === t.id ? 'bg-accent-fill text-on-fill' : 'text-secondary hover:bg-overlay/5'}`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
        }
      />

      {loading && !status && <LoadingState label="Loading git data…" />}
      {error && <ErrorState message={error} endpoint="/api/git/*" onRetry={load} />}

      {tab === 'status' && status && (
        <div className="space-y-4">
          <div className="card-padded flex items-center gap-3">
            <GitBranch size={16} className="text-accent" />
            <span className="text-sm font-mono text-primary">{status.branch}</span>
            <span className="text-xs text-muted">{status.changes.length} changed file{status.changes.length !== 1 ? 's' : ''}</span>
            {status.changes.length > 0 && (
              <button type="button" className="btn-secondary ml-auto text-xs" aria-expanded={diffOpen} onClick={toggleDiff}>
                <FileDiff size={13} /> {diffOpen ? 'Hide diff' : 'View diff'}
              </button>
            )}
          </div>
          {diffOpen && (
            <div className="card-padded">
              {diffLoading && !diff && <p className="text-xs text-muted">Loading diff…</p>}
              {diffError && <p role="alert" className="text-xs text-critical">{diffError} <button type="button" className="underline" onClick={() => void loadDiff()}>Retry</button></p>}
              {diff?.truncated && (
                <p role="status" className="mb-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning">The diff exceeded the server's size or file budget and was cut short.</p>
              )}
              {!!diff?.hiddenFiles?.length && (
                <p role="status" className="mb-2 rounded-md border border-subtle bg-raised px-2 py-1 text-xs text-muted">Withheld (a sensitive path, or a copy or move of one): {diff.hiddenFiles.join(', ')}</p>
              )}
              {diff && (
                <DiffViewSafe
                  key={`${profile}|${ownerNodeId ?? ''}|${diffWhitespace}`}
                  patch={diff.patch}
                  emptyMessage="No uncommitted changes."
                  className="max-h-[32rem] overflow-y-auto"
                  hideWhitespace={diffWhitespace}
                  onToggleWhitespace={toggleDiffWhitespace}
                />
              )}
            </div>
          )}
          {status.changes.length === 0 ? (
            <EmptyState
              icon={GitBranch}
              title="Working tree clean"
              description={worktrees?.length
                ? `Nothing to commit in this checkout. This repository has ${worktrees.length} other worktree${worktrees.length !== 1 ? 's' : ''}; see the Worktrees tab.`
                : 'Nothing to commit.'}
            />
          ) : (
            <div className="card overflow-hidden">
              <table className="table-base">
                <thead>
                  <tr>
                    <th className="w-16">Status</th>
                    <th>Path</th>
                  </tr>
                </thead>
                <tbody>
                  {status.changes.map((c, i) => (
                    <tr key={i}>
                      <td><span className="font-mono text-xs bg-raised px-1.5 py-0.5 rounded">{c.status}</span></td>
                      <td className="font-mono text-xs text-primary">{c.path}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'worktrees' && (
        <div className="space-y-4">
          <WorkspacesOverviewPanel profile={profile} />
          {worktreesError && !loading && (
            <EmptyState icon={FolderGit2} title="Worktrees unavailable" description={worktreesError} />
          )}
          {worktrees && (
            <>
              <p className="text-xs text-muted">
                Each agent job and chat works in its own copy of the repository. Parasaur removes the worktrees it created once they are clean and their pull request is merged or closed; worktrees you added yourself stay.
              </p>
              {worktrees.length === 0 ? (
                <EmptyState icon={FolderGit2} title="No worktrees" description="No agent job or chat has a worktree right now." />
              ) : (
                <div className="card overflow-hidden">
                  <table className="table-base">
                    <thead>
                  <tr>
                    <th>Branch</th>
                    <th>Pull request</th>
                    <th className="w-28">Changed files</th>
                    <th>Path</th>
                  </tr>
                </thead>
                <tbody>
                  {worktrees.map((worktree) => {
                    // ponytail: joined by branch name against the PR tab's list (latest 30, forks not distinguished).
                    const pullRequest = worktree.branch ? prs?.prs.find((pr) => pr.headRefName === worktree.branch) : undefined;
                    return (
                      <tr key={worktree.path}>
                        <td className="font-mono text-xs text-primary">{worktree.branch ?? `detached at ${worktree.head.slice(0, 8)}`}</td>
                        <td className="text-sm text-primary">
                          {pullRequest ? (
                            <span className="inline-flex items-center gap-2">
                              <span className="text-xs text-muted">#{pullRequest.number}</span>
                              {pullRequest.title}
                              {pullRequest.isDraft && <span className="text-xs text-muted">[draft]</span>}
                              {pullRequest.url && (
                                <ExternalAnchor href={pullRequest.url} className="text-muted hover:text-primary">
                                  <ExternalLink size={13} />
                                </ExternalAnchor>
                              )}
                            </span>
                          ) : (
                            <span className="text-xs text-muted">No open pull request</span>
                          )}
                        </td>
                        <td className="text-xs text-secondary">{worktree.changedFiles === null ? 'unreadable' : worktree.changedFiles}</td>
                        <td className="font-mono text-xs text-muted">{worktree.path}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
            </>
          )}
        </div>
      )}

      {tab === 'log' && log && (
        <div className="card overflow-hidden">
          <table className="table-base">
            <thead>
              <tr>
                <th className="w-16">Hash</th>
                <th>Subject</th>
                <th className="w-32">Author</th>
                <th className="w-24">When</th>
              </tr>
            </thead>
            <tbody>
              {log.commits.map((c) => (
                <tr key={c.hash}>
                  <td><span className="font-mono text-xs text-muted">{c.short}</span></td>
                  <td className="text-sm text-primary">{c.subject}</td>
                  <td className="text-xs text-secondary">{c.author}</td>
                  <td className="text-xs text-muted">{c.ago}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {log.commits.length === 0 && (
            <EmptyState icon={GitCommit} title="No commits" description="No commit history found." />
          )}
        </div>
      )}

      {tab === 'prs' && prs && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-primary">Open pull requests</h3>
            <button type="button" onClick={() => { setReviewTarget(null); setReviewOpen(true); }} className="btn-primary text-xs">Review and create</button>
          </div>

          {prs.warning && <p className="text-xs text-muted italic">{prs.warning}</p>}

          {prs.prs.length === 0 && !prs.warning ? (
            <EmptyState icon={GitPullRequest} title="No open PRs" description="No open pull requests for this profile." />
          ) : (
            <div className="card overflow-hidden">
              <table className="table-base">
                <thead>
                  <tr>
                    <th className="w-16">#</th>
                    <th>Title</th>
                    <th className="w-24">Branch</th>
                    <th className="w-16"></th>
                  </tr>
                </thead>
                <tbody>
                  {prs.prs.map((pr, i) => (
                    <tr key={i} className="cursor-pointer hover:bg-raised/50" onClick={() => { setReviewTarget(pr); setReviewOpen(true); }}>
                      <td className="text-muted text-xs">#{pr.number}</td>
                      <td className="text-sm text-primary">
                        {pr.title}
                        {pr.isDraft && <span className="ml-2 text-xs text-muted">[draft]</span>}
                      </td>
                      <td className="font-mono text-xs text-secondary">{pr.headRefName ?? ''}</td>
                      <td>
                        {pr.url ? (
                          <ExternalAnchor href={pr.url} onClick={(event) => event.stopPropagation()} className="text-muted hover:text-primary">
                            <ExternalLink size={13} />
                          </ExternalAnchor>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {reviewOpen && (
        <CommitPrDialog
          profile={profile}
          nodeId={status?.ownerNodeId}
          providerRequest={reviewTarget}
          mergeRequest={reviewTarget ? dashboardStatus?.merge_requests.find(request => request.branch === reviewTarget.headRefName) : null}
          onClose={() => setReviewOpen(false)}
          onChanged={() => void load()}
        />
      )}
    </div>
  );
}
