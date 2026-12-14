import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FolderGit2, Pin, Search } from 'lucide-react';
import type { ChatNodeInfo, ChatSearchResponse, ChatSessionSummary, ProfileSummary, ProjectSummary } from '@git-agent-harness/contracts';
import { highlightParts } from '@git-agent-harness/shared';
import { formatChatName } from '../lib/format.js';
import { BoundedCollection } from './BoundedCollection.js';
import { projectKey } from '@git-agent-harness/contracts';
import { useUiStore } from '../store/uiStore.js';
import { useGahStore } from '../store/gahStore.js';
import { gahApi, pairingApi } from '../api/client.js';

/**
 * The chat page's navigator: every configured project and every conversation
 * in the selected project is one click away. Archived conversations stay
 * available behind a disclosure instead of crowding the working set.
 *
 * Local configured profiles remain chattable. Imported remote projects carry
 * their owning node and conversation identity so equal names cannot collide.
 */
export function ProjectRail({
  currentProfile,
  profiles,
  sessions,
  selectedSessionId,
  onSelect,
  onSessionSelect,
  sessionsError,
  onRetrySessions,
  onProjectAdded,
  onTogglePin
}: {
  currentProfile: string;
  profiles: (ProfileSummary & Partial<Pick<ProjectSummary, 'node_id' | 'chat_profile'>>)[];
  sessions: ChatSessionSummary[];
  selectedSessionId: string | null;
  onSelect: (profile: string | null, nodeId?: string) => void;
  /** Open a chat; `focusMessage` scrolls the conversation to that transcript
   * row, identified by its stable rowId. */
  onSessionSelect: (sessionId: string | null, focusMessage?: { rowId: string; index: number }) => void;
  sessionsError: boolean;
  onRetrySessions: () => void;
  onProjectAdded: (profile: ProjectSummary) => void;
  onTogglePin?: (sessionId: string, pinned: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [nodes, setNodes] = useState<ChatNodeInfo[]>([]);
  const [nodesError, setNodesError] = useState(false);
  const [nodeId, setNodeId] = useState('');
  const [provider, setProvider] = useState<'auto' | 'gitlab'>('auto');
  const [providerApiBase, setProviderApiBase] = useState('');
  const [providerProjectId, setProviderProjectId] = useState('');
  const gitlab = provider === 'gitlab' || /^(https:\/\/|ssh:\/\/(git@)?|git@)gitlab\.com[/:]/i.test(gitUrl.trim());
  const loadNodes = () => {
    setNodesError(false);
    return gahApi.getChatNodes().then((result) => setNodes(result.nodes)).catch(() => setNodesError(true));
  };
  useEffect(() => { void loadNodes(); }, []);
  // Import writes node configuration, so only the owner sees the form; unknown access fails closed.
  const [owner, setOwner] = useState<boolean | null>(null);
  useEffect(() => { pairingApi.session().then((session) => setOwner(session.principal.kind === 'owner')).catch(() => setOwner(false)); }, []);
  const localNodeId = nodes.find((node) => node.role === 'central')?.nodeId || '';
  const nodeName = (id: string) => nodes.find((node) => node.nodeId === id)?.displayName || id || 'This node';
  const [reclone, setReclone] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  const sorted = useMemo(
    () => [...profiles].sort((a, b) => (a.display_name || a.name).localeCompare(b.display_name || b.name)),
    [profiles]
  );
  const liveSessions = useMemo(() => {
    const live = sessions.filter((session) => session.outcome === 'live');
    return [...live.filter((session) => session.pinned), ...live.filter((session) => !session.pinned)];
  }, [sessions]);
  const archivedSessions = sessions.filter((session) => session.outcome !== 'live');
  const sessionClasses = (active: boolean) =>
    `block w-full rounded-md px-2 py-1.5 text-left ${active ? 'bg-accent/15' : 'hover:bg-overlay/5'}`;

  // Message-text search over the stored chat history, debounced per keystroke.
  // Archived chats match too (the same query filters the archive list below).
  // Results are cleared on every query/project change and a response is only
  // accepted for the profile it was requested for, so a stale hit can never be
  // clicked under a different project. The previous request is aborted in the
  // effect cleanup (the server also keeps a single scan in flight).
  const [messageResults, setMessageResults] = useState<ChatSearchResponse | null>(null);
  const [messageSearchError, setMessageSearchError] = useState(false);
  const [searchNonce, setSearchNonce] = useState(0);
  const messageSearchRef = useRef(0);
  useEffect(() => {
    const trimmed = query.trim();
    const requestId = ++messageSearchRef.current;
    setMessageResults(null);
    setMessageSearchError(false);
    if (!trimmed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      gahApi.searchChats(trimmed, { profile: currentProfile, includeArchived: true, signal: controller.signal })
        .then((response) => {
          if (messageSearchRef.current !== requestId || controller.signal.aborted) return;
          // Reject before rendering: only results for the profile and query
          // this effect was started with may be displayed or clicked.
          const matching = response.results.filter((result) => result.profile === currentProfile);
          setMessageResults(response.query === trimmed && response.results.length === matching.length
            ? response
            : { ...response, results: matching });
          setMessageSearchError(false);
        })
        .catch(() => {
          if (messageSearchRef.current !== requestId || controller.signal.aborted) return;
          setMessageResults(null);
          setMessageSearchError(true);
        });
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, currentProfile, searchNonce]);
  const openMessageResult = (result: ChatSearchResponse['results'][number], match?: ChatSearchResponse['results'][number]['matches'][number]) => {
    // Guard against a stale result from another project: never open a session
    // id under a profile it was not returned for.
    if (result.profile !== currentProfile) return;
    // The default conversation has no session id in the rail.
    onSessionSelect(result.sessionId === 'default' ? null : result.sessionId, match ? { rowId: match.rowId, index: match.index } : undefined);
  };

  const pendingAction = useUiStore((state) => state.pendingAction);
  const requestAction = useUiStore((state) => state.requestAction);
  const [importOpen, setImportOpen] = useState(false);
  useEffect(() => {
    if (pendingAction !== 'import') return;
    setImportOpen(true);
    requestAction(null);
  }, [pendingAction, requestAction]);

  const importProject = async () => {
    if (!gitUrl.trim()) return;
    setSaving(true);
    setMessage(null);
    try {
      const result = await gahApi.importProject({
        gitUrl: gitUrl.trim(), reclone, ...(nodeId ? { nodeId } : {}),
        ...(gitlab ? { provider: 'gitlab', providerProjectId: providerProjectId.trim(), ...(providerApiBase.trim() ? { providerApiBase: providerApiBase.trim() } : {}) } : {})
      });
      onProjectAdded(result.project);
      void useGahStore.getState().fetchProfiles({ force: true });
      onSelect(result.project.chat_profile, result.project.node_id);
      setGitUrl('');
      setReclone(false);
      setProviderProjectId('');
      const languages = result.detectedLanguages.length > 0
        ? ` Detected ${result.detectedLanguages.join(', ')}.`
        : '';
      const validation = result.validationCommands.length > 0
        ? ` Validation: ${result.validationCommands.join(', ')}.`
        : ' No validation command was detected.';
      setMessage({ tone: 'success', text: `${result.checkoutStatus} ${result.project.repo}.${languages}${validation}` });
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <aside className="card h-full overflow-y-auto p-3" aria-label="Chat navigation">
      <details open>
        <summary className="group flex cursor-pointer list-none items-center justify-between gap-2 rounded px-1 pb-2 text-xs font-semibold uppercase tracking-wide text-muted marker:content-none hover:text-primary">
          <span className="flex items-center gap-1">
            <ChevronRight size={12} className="transition-transform group-open:rotate-90" aria-hidden="true" />
            Projects
          </span>
          <span className="tabular-nums">{sorted.length}</span>
        </summary>

        <nav aria-label="Projects" className="space-y-1">
          {sorted.length === 0 && (
            <p className="px-2 py-3 text-xs leading-relaxed text-muted">Import a repository below to start.</p>
          )}
          {[...new Set(sorted.map((project) => project.node_id || localNodeId))].map((owner) => (
            <section key={owner} aria-label={`Projects on ${nodeName(owner)}`} className="space-y-0.5 pt-2 first:pt-0">
              <h3 className="px-2 text-[11px] text-muted break-words">{nodeName(owner)}</h3>
              {sorted.filter((project) => (project.node_id || localNodeId) === owner).map((project) => {
                const selection = project.chat_profile || project.name;
                const active = selection === currentProfile;
                return (
                  <button key={projectKey({ node_id: owner, name: project.name })} type="button"
                    onClick={() => onSelect(selection, owner || undefined)}
                    className={`block w-full rounded-md px-2 py-1.5 text-left ${active ? 'bg-accent/15' : 'hover:bg-overlay/5'}`}
                    aria-current={active ? 'page' : undefined} title={`Runs on ${nodeName(owner)}`}>
                    <span className="block truncate text-sm text-primary">{project.display_name || project.name}</span>
                    <span className="block truncate text-[11px] text-muted">{project.repo}</span>
                  </button>
                );
              })}
            </section>
          ))}
        </nav>
      </details>

      <section className="mt-3 border-t border-subtle pt-3" aria-labelledby="chat-list-title">
        <div className="flex items-center justify-between gap-2 px-1 pb-2">
          <h3 id="chat-list-title" className="text-xs font-semibold uppercase tracking-wide text-muted">Chats</h3>
          {sessionsError ? (
            <button type="button" onClick={onRetrySessions} className="text-[11px] text-warning hover:text-primary">Retry</button>
          ) : (
            <span className="text-xs tabular-nums text-muted">{liveSessions.length + 1}</span>
          )}
        </div>
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
          aria-label="Filter chats and search message text" placeholder="Search chats and messages"
          className="mb-2 w-full rounded-md border border-subtle bg-raised px-2 py-1.5 text-base text-primary placeholder:text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent sm:text-sm" />
        <nav aria-label="Chats" className="space-y-1">
          <BoundedCollection<ChatSessionSummary | null> key={currentProfile} items={[null, ...liveSessions]} query={query}
            label="chats" emptyMessage="No chats yet."
            searchText={(session) => session ? `${formatChatName(session)} ${session.branch} ${session.prNumber ?? ''}` : 'Default conversation'}
            isSelected={(session) => (session?.id ?? null) === selectedSessionId}>
            {(session) => {
              const active = (session?.id ?? null) === selectedSessionId;
              if (!session) {
                return (
                  <button key="default" type="button" onClick={() => onSessionSelect(null)}
                    className={sessionClasses(active)}
                    aria-current={active ? 'page' : undefined}>
                    <span className="block truncate text-sm text-primary">Default conversation</span>
                  </button>
                );
              }
              return (
                <div key={session.id} className={`group flex items-start gap-1 rounded-md ${active ? 'bg-accent/15' : 'hover:bg-overlay/5'}`}>
                  <button type="button" onClick={() => onSessionSelect(session.id)}
                    className="min-w-0 flex-1 px-2 py-1.5 text-left"
                    aria-current={active ? 'page' : undefined}>
                    <span className="flex items-center gap-1 text-sm text-primary">
                      {session.pinned && <Pin size={11} className="shrink-0 text-accent" aria-hidden="true" />}
                      <span className="truncate">{formatChatName(session)}</span>
                    </span>
                    <span className="block truncate text-[11px] text-muted">{session.branch}</span>
                    {session.titleSuggestion && <span className="block truncate text-[11px] text-muted">Suggested by {session.titleSuggestion.backendInstance ?? session.titleSuggestion.backend} · {session.titleSuggestion.actualModel ?? session.titleSuggestion.effectiveModel}</span>}
                  </button>
                  {onTogglePin && (
                    <button
                      type="button"
                      onClick={() => onTogglePin(session.id, !session.pinned)}
                      aria-label={session.pinned ? 'Unpin chat' : 'Pin chat'}
                      aria-pressed={Boolean(session.pinned)}
                      title={session.pinned ? 'Unpin chat' : 'Pin chat'}
                      className={`mt-1 mr-1 shrink-0 rounded p-1 transition-opacity ${
                        session.pinned ? 'text-accent opacity-100' : 'text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-primary'
                      }`}
                    >
                      <Pin size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            }}
          </BoundedCollection>
        </nav>

        {query.trim() !== '' && messageSearchError && (
          <p role="alert" className="mt-2 border-t border-subtle px-2 pt-2 text-[11px] leading-relaxed text-critical">
            Message search failed. <button type="button" className="underline" onClick={() => setSearchNonce((n) => n + 1)}>Retry</button>
          </p>
        )}
        {query.trim() !== '' && !messageSearchError && messageResults && messageResults.results.length > 0 && (
          <div className="mt-2 border-t border-subtle pt-2">
            <h4 className="flex items-center gap-1 px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
              <Search size={12} aria-hidden="true" />
              In messages · {messageResults.results.length} {messageResults.results.length === 1 ? 'chat' : 'chats'}
              {messageResults.truncated ? ' · capped' : ''}
            </h4>
            <nav aria-label="Message matches" className="space-y-1">
              {messageResults.results.map((result) => (
                <div key={result.sessionId}>
                  <button type="button" onClick={() => openMessageResult(result)}
                    className="block w-full rounded-md px-2 py-1 text-left hover:bg-overlay/5"
                    title={result.branch}>
                    <span className="block truncate text-xs font-medium text-secondary">
                      {result.sessionId === 'default' ? 'Default conversation' : (result.title ?? formatChatName({ id: result.sessionId, title: result.title }))}
                    </span>
                  </button>
                  {result.matches.slice(0, 5).map((match, matchIndex) => (
                    <button key={matchIndex} type="button"
                      onClick={() => openMessageResult(result, match)}
                      className="block w-full rounded-md px-4 py-1 text-left hover:bg-overlay/5"
                      title="Open this chat at the message">
                      <span className="block truncate text-[11px] text-muted">
                        {highlightParts(match.snippet, messageResults.query).map((part, partIndex) => part.match
                          ? <mark key={partIndex} className="rounded-sm bg-accent/40 px-0.5 text-primary">{part.text}</mark>
                          : <span key={partIndex}>{part.text}</span>)}
                      </span>
                    </button>
                  ))}
                  {result.matches.length > 5 && (
                    <p className="px-4 py-0.5 text-[11px] text-muted">+{result.matches.length - 5} more in this chat</p>
                  )}
                </div>
              ))}
            </nav>
          </div>
        )}

        {archivedSessions.length > 0 && (
          <details className="mt-2" open={archivedSessions.some((session) => session.id === selectedSessionId) || undefined}>
            <summary className="cursor-pointer select-none rounded px-2 py-1 text-xs text-muted hover:bg-overlay/5 hover:text-primary">
              Archived ({archivedSessions.length})
            </summary>
            <nav aria-label="Archived chats" className="mt-1 space-y-1">
              <BoundedCollection key={currentProfile} items={archivedSessions} query={query} label="archived chats"
                emptyMessage="No archived chats."
                searchText={(session) => `${formatChatName(session)} ${session.branch} ${session.prNumber ?? ''}`}
                isSelected={(session) => session.id === selectedSessionId}>
                {(session) => (
                  <button key={session.id} type="button" onClick={() => onSessionSelect(session.id)}
                    className={sessionClasses(session.id === selectedSessionId)}
                    aria-current={session.id === selectedSessionId ? 'page' : undefined}>
                    <span className="block truncate text-sm text-secondary">{formatChatName(session)}</span>
                    <span className="block truncate text-[11px] text-muted">{session.branch}</span>
                    {session.titleSuggestion && <span className="block truncate text-[11px] text-muted">Suggested by {session.titleSuggestion.backendInstance ?? session.titleSuggestion.backend} · {session.titleSuggestion.actualModel ?? session.titleSuggestion.effectiveModel}</span>}
                  </button>
                )}
              </BoundedCollection>
            </nav>
          </details>
        )}
      </section>

      <div className="mt-4 border-t border-subtle pt-3 space-y-2">
        {owner === false && <p className="text-[11px] leading-relaxed text-muted">Owner access is required to import repositories. Sign in under Settings → Connection & pairing.</p>}
        {owner && <details className="pt-1" open={importOpen} onToggle={(event) => setImportOpen(event.currentTarget.open)}>
          <summary className="cursor-pointer select-none text-xs font-medium text-secondary hover:text-primary">Import from Git</summary>
          <div className="mt-2 space-y-2">
            <label className="block space-y-1 text-xs text-secondary">
              <span>Import on</span>
              <select value={nodeId} onChange={(event) => setNodeId(event.target.value)} disabled={saving}
                className="w-full rounded-md border border-subtle bg-raised px-2 py-2 text-base text-primary">
                <option value="">{nodeName(localNodeId)} (central)</option>
                {nodes.filter((node) => node.role === 'worker').map((node) => <option key={node.nodeId} value={node.nodeId}>{node.displayName}</option>)}
              </select>
            </label>
            {nodesError && <p role="alert" className="text-xs text-critical">Could not load worker nodes. <button type="button" onClick={loadNodes} className="underline">Retry node list</button></p>}
            <label className="block space-y-1 text-xs text-secondary" htmlFor="project-git-url">
              <span>Git repository URL</span>
              <input id="project-git-url" type="text" value={gitUrl} onChange={(event) => setGitUrl(event.target.value)} disabled={saving}
                placeholder="https://github.com/owner/repo"
                className="w-full rounded-md border border-subtle bg-raised px-2 py-2 text-base text-primary placeholder:text-muted" />
            </label>
            <label className="block space-y-1 text-xs text-secondary">
              <span>Repository provider</span>
              <select value={provider} onChange={(event) => setProvider(event.target.value as 'auto' | 'gitlab')} disabled={saving}
                className="w-full rounded-md border border-subtle bg-raised px-2 py-2 text-base text-primary">
                <option value="auto">GitHub.com or GitLab.com</option>
                <option value="gitlab">GitLab, including custom hosts</option>
              </select>
            </label>
            {gitlab && <>
              <label className="block space-y-1 text-xs text-secondary">
                <span>GitLab project ID</span>
                <input value={providerProjectId} onChange={(event) => setProviderProjectId(event.target.value)} inputMode="numeric" disabled={saving}
                  aria-describedby="gitlab-project-id-hint" className="w-full rounded-md border border-subtle bg-raised px-2 py-2 text-base text-primary" />
              </label>
              <p id="gitlab-project-id-hint" className="text-xs text-muted">Copy the numeric ID from the GitLab project overview.</p>
              <label className="block space-y-1 text-xs text-secondary">
                <span>GitLab API URL (optional)</span>
                <input value={providerApiBase} onChange={(event) => setProviderApiBase(event.target.value)} disabled={saving}
                  placeholder="https://gitlab.example.com/api/v4" aria-describedby="gitlab-api-hint"
                  className="w-full rounded-md border border-subtle bg-raised px-2 py-2 text-base text-primary placeholder:text-muted" />
              </label>
              <p id="gitlab-api-hint" className="text-xs text-muted">Use /api/v4 on the repository host. Include a custom port when required.</p>
            </>}
            <label className="flex items-start gap-2 text-[11px] leading-snug text-muted">
              <input type="checkbox" checked={reclone} onChange={(event) => setReclone(event.target.checked)} className="mt-0.5" />
              Re-clone an existing clean managed checkout
            </label>
            <button type="button" onClick={importProject} disabled={saving || !gitUrl.trim() || (gitlab && !/^[1-9][0-9]*$/.test(providerProjectId.trim()))} className="btn-primary w-full !min-h-0 text-xs">
              <FolderGit2 size={14} aria-hidden="true" />
              {saving ? 'Working…' : 'Import repository'}
            </button>
          </div>
        </details>}

        {message && (
          <p role={message.tone === 'error' ? 'alert' : 'status'} className={`text-[11px] leading-relaxed ${message.tone === 'error' ? 'text-critical' : 'text-secondary'}`}>
            {message.text}
          </p>
        )}
      </div>
    </aside>
  );
}
