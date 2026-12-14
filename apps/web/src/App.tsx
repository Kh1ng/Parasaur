import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ErrorState, LoadingState } from './components/ui/EmptyState.js';
import { useWebSocket } from './ws/WebSocketContext.js';
import { OverviewPage } from './pages/OverviewPage.js';
import { ActivityBar, Navbar, PageTabs } from './components/Navbar.js';
import { PwaStatusBars } from './components/PwaStatusBars.js';
import { GahUpdateBanner } from './components/GahUpdateBanner.js';
import { SampleDataBanner } from './components/SampleDataBanner.js';
import { SessionDetailModal } from './components/SessionDetailModal.js';
import type { Session } from '@git-agent-harness/contracts';
import { isSideView, readNavigation, takeActivityDeepLink, updateNavigation, type MainPage, type Page, type SideView } from './lib/navigationState.js';
import { activityApi, gahApi } from './api/client.js';
import type { DeviceAgentsSnapshot } from '@git-agent-harness/contracts';
import { NotificationsMenu } from './components/NotificationsMenu.js';
import { SubscriptionUsageMenu } from './components/SubscriptionUsageMenu.js';
import { WorkingNowMenu } from './components/WorkingNowMenu.js';
import { workingNow } from './lib/kanbanBoard.js';
import { busySubscriptionIds, subscriptionUsage } from './lib/subscriptionUsage.js';
import { useGahStore } from './store/gahStore.js';
import { Command, Maximize2, PanelRight, X } from 'lucide-react';
import { WorkDetailDrawer } from './components/WorkDetailDrawer.js';
import { generateProviderInstanceId } from '@git-agent-harness/shared';
import { useUiStore } from './store/uiStore.js';
import type { EmbedContext } from './lib/embed.js';
import { createCommands, type CommandWhen } from './lib/commands.js';
import { formatCombo, isMacPlatform, resolveBindings } from './lib/shortcuts.js';
import { useShortcuts } from './hooks/useShortcuts.js';
import { CommandPalette } from './components/CommandPalette.js';
import { ShortcutsHelpDialog } from './components/ShortcutsHelpDialog.js';
import { MobileBottomNav } from './components/MobileBottomNav.js';

const AgentsPage = lazy(() => import('./pages/AgentsPage.js').then((module) => ({ default: module.AgentsPage })));
const WorkPage = lazy(() => import('./pages/WorkPage.js').then((module) => ({ default: module.WorkPage })));
const KanbanPage = lazy(() => import('./pages/KanbanPage.js').then((module) => ({ default: module.KanbanPage })));
const TelemetryPage = lazy(() => import('./pages/TelemetryPage.js').then((module) => ({ default: module.TelemetryPage })));
const QuotaPage = lazy(() => import('./pages/QuotaPage.js').then((module) => ({ default: module.QuotaPage })));
const EventsPage = lazy(() => import('./pages/EventsPage.js').then((module) => ({ default: module.EventsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage.js').then((module) => ({ default: module.SettingsPage })));
const ManagerChatPage = lazy(() => import('./pages/ManagerChatPage.js').then((module) => ({ default: module.ManagerChatPage })));
const GitPage = lazy(() => import('./pages/GitPage.js').then((module) => ({ default: module.GitPage })));
const NodesPage = lazy(() => import('./pages/NodesPage.js').then((module) => ({ default: module.NodesPage })));
const PlanningPage = lazy(() => import('./pages/PlanningPage.js').then((module) => ({ default: module.PlanningPage })));
const RunningAgentsPanel = lazy(() => import('./pages/RunningAgentsPanel.js').then((module) => ({ default: module.RunningAgentsPanel })));
const IssuesPanel = lazy(() => import('./pages/IssuesPanel.js').then((module) => ({ default: module.IssuesPanel })));
const EmbedSurface = lazy(() => import('./pages/EmbedPage.js').then((module) => ({ default: module.EmbedSurface })));
const ProfilePanel = lazy(() => import('./pages/ProfilePanel.js').then((module) => ({ default: module.ProfilePanel })));

export type { Page } from './lib/navigationState.js';

/** From this width the sidebar opens beside the main panel; below it, an open
 * sidebar view takes the whole content area. */
const SPLIT_LAYOUT = '(min-width: 1280px)';

const SIDE_VIEW_LABELS: Record<SideView, string> = { events: 'Activity', issues: 'Git issues', agents: 'Running agents', profile: 'Profile', settings: 'Settings' };

/** The navbar's subscription rings follow the quota snapshot at this cadence. */
const QUOTA_REFRESH_MS = 60 * 1000;
const DEVICE_AGENTS_REFRESH_MS = 10 * 1000;

export function App({ standaloneEmbedContext = null }: { /** A standalone link (`/?gitlab=…`, the panel's pop-out) opens the
  * same context view the embed route shows, inside this app shell. */ standaloneEmbedContext?: EmbedContext | null }) {
  const [currentPage, setCurrentPage] = useState<MainPage>(() => readNavigation().page);
  const [embedContext, setEmbedContext] = useState<EmbedContext | null>(standaloneEmbedContext);
  const [sideView, setSideView] = useState<SideView | null>(() => (new URLSearchParams(window.location.hash.slice(1)).has('pair') || new URLSearchParams(window.location.hash.slice(1)).has('gah_signin') || new URLSearchParams(window.location.search).has('pairingRequest')) ? 'settings' : readNavigation().side);
  // Chat lives in the right sidebar; `currentPage === 'chat'` is the same chat expanded over the main panel.
  const [chatDocked, setChatDocked] = useState(() => readNavigation().dock === 'chat');
  const [pageBehindChat, setPageBehindChat] = useState<MainPage>('overview');
  useEffect(() => updateNavigation({ page: currentPage, side: sideView, dock: chatDocked && currentPage !== 'chat' ? 'chat' : null }), [currentPage, sideView, chatDocked]);
  const [selectedSession, setSelectedSession] = useState<Session | null>(null);
  const [linkedSessionId, setLinkedSessionId] = useState(() => new URLSearchParams(window.location.search).get('session'));
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  // The Git issues sidebar grows while it shows an issue's detail; Overview opens its work there.
  const [sideDetailOpen, setSideDetailOpen] = useState(false);
  const [sideWorkId, setSideWorkId] = useState<string | null>(null);
  // A factory job being watched live takes the same sidebar.
  // The Running agents sidebar shows the job picked here, or the first one running.
  const [sideRunId, setSideRunId] = useState<string | null>(null);
  useEffect(() => { if (sideView !== 'issues') setSideWorkId(null); if (sideView !== 'agents') setSideRunId(null); }, [sideView]);
  const openWorkInSidebar = (workId: string) => { setSideWorkId(workId); setSideView('issues'); };
  const watchRun = (run: { runId: string }) => { setSideRunId(run.runId); setSideView('agents'); };
  // A push or feed link names the notification it opened; opening it reads it.
  const [openedActivityId] = useState(takeActivityDeepLink);
  useEffect(() => {
    if (openedActivityId) void activityApi.markRead([openedActivityId]).catch(() => { /* It stays unread and visible. */ });
  }, [openedActivityId]);
  const profileOverride = useUiStore((state) => state.profileOverride);
  const requestAction = useUiStore((state) => state.requestAction);
  const notificationPopups = useUiStore((state) => state.notificationPopups);
  const shortcutRemaps = useUiStore((state) => state.shortcutRemaps);
  const shortcutsHelpOpen = useUiStore((state) => state.shortcutsHelpOpen);
  const setShortcutsHelpOpen = useUiStore((state) => state.setShortcutsHelpOpen);
  const issueChatCommand = useUiStore((state) => state.issueChatCommand);
  const chatTurnRunning = useUiStore((state) => state.chatTurnRunning);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const { isConnected, isConnecting, sessions, liveActivity, activityUnreadCount, profile, sendMessage, activityRevision, reconnectSeq, controllerActivity } = useWebSocket();
  useEffect(() => {
    if (!linkedSessionId) return;
    const session = sessions.find(candidate => candidate.id === linkedSessionId);
    if (!session) return;
    setSelectedSession(session);
    setLinkedSessionId(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('session');
    window.history.replaceState(window.history.state, '', url);
  }, [sessions, linkedSessionId]);
  // The quota snapshot feeds the navbar's subscription rings on every page.
  const quota = useGahStore((state) => state.quota);
  const fetchQuota = useGahStore((state) => state.fetchQuota);
  const activeProfile = profileOverride ?? profile ?? undefined;
  const profiles = useGahStore((state) => state.profiles);
  const fetchProfiles = useGahStore((state) => state.fetchProfiles);
  const noProjects = profiles.data?.length === 0 && !profiles.error;
  useEffect(() => {
    fetchQuota({ profile: activeProfile, since: '7d' });
    const timer = window.setInterval(() => fetchQuota({ profile: activeProfile, since: '7d' }, { force: true }), QUOTA_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [activeProfile, fetchQuota, reconnectSeq]);
  const subscriptions = useMemo(() => subscriptionUsage(quota.data), [quota.data]);
  const statusResource = useGahStore((state) => state.status);
  const statusSnapshot = statusResource.key === (activeProfile ?? '') ? statusResource.data : null;
  const statusUnavailable = !statusSnapshot || Boolean(statusResource.error);
  const fetchStatus = useGahStore(state => state.fetchStatus);
  useEffect(() => {
    if (profiles.data?.length) void fetchStatus(activeProfile, { force: true });
  }, [activeProfile, profiles.data?.length, fetchStatus, reconnectSeq, activityRevision]);

  // The device's agent processes: what the factory is running right now, and what runs beside it.
  const [deviceAgents, setDeviceAgents] = useState<{ data: DeviceAgentsSnapshot | null; error: string | null }>({ data: null, error: null });
  // Each read scans the device's processes: fast while an agents view shows them, at the
  // quota cadence for the navbar rings otherwise, and not at all from a hidden tab.
  const agentsVisible = currentPage === 'overview' || currentPage === 'agentpool' || currentPage === 'kanban' || sideView === 'agents';
  useEffect(() => {
    let current = true;
    const load = () => document.hidden ? undefined : gahApi.getDeviceAgents()
      .then((data) => { if (current) setDeviceAgents({ data, error: null }); })
      .catch((err) => { if (current) setDeviceAgents((state) => ({ data: state.data, error: err instanceof Error ? err.message : String(err) })); });
    void load();
    const timer = window.setInterval(load, agentsVisible ? DEVICE_AGENTS_REFRESH_MS : QUOTA_REFRESH_MS);
    return () => { current = false; window.clearInterval(timer); };
  }, [reconnectSeq, agentsVisible]);
  const busySubscriptions = busySubscriptionIds({ subscriptions, sessions: isConnected ? sessions : [],
    runningWorkers: statusUnavailable ? [] : statusSnapshot?.running_workers ?? [], nodeId: statusSnapshot?.node_id });

  // The navbar uses the same worker roster as the page counters.
  const loopRunning = useGahStore((state) => state.loopStatus.data?.running ?? null);
  const working = useMemo(() => workingNow({ status: statusSnapshot, statusUnavailable, quota: quota.data, controllerRuns: controllerActivity, factoryAgents: deviceAgents.data?.factory_agents ?? [], loopRunning, now: Date.now() }),
    [statusSnapshot, statusUnavailable, quota.data, controllerActivity, deviceAgents.data, loopRunning]);

  /** Pages link to each other by name; a sidebar view opens in the sidebar.
   * Any page navigation leaves the GitLab context view first. */
  const navigate = (page: Page) => {
    setEmbedContext(null);
    if (isSideView(page)) return setSideView(page);
    const split = window.matchMedia(SPLIT_LAYOUT).matches;
    if (!split) { setSideView(null); setChatDocked(false); }
    // Beside the main panel when there is room; an expanded chat stays expanded.
    if (page === 'chat' && split && currentPage !== 'chat') return setChatDocked(true);
    setCurrentPage(page);
  };
  const toggleChat = () => {
    // Expanded, the Chat button docks the chat back beside the main panel.
    if (currentPage === 'chat') { if (window.matchMedia(SPLIT_LAYOUT).matches) expandChat(false); }
    else if (chatDocked) setChatDocked(false);
    else navigate('chat');
  };
  const expandChat = (expanded: boolean) => {
    if (expanded) setPageBehindChat(currentPage === 'chat' ? pageBehindChat : currentPage);
    setCurrentPage(expanded ? 'chat' : pageBehindChat);
    setChatDocked(!expanded);
  };
  // The one command registry (lib/commands.ts) wired to this shell; a single
  // window keydown listener (hooks/useShortcuts.ts) dispatches it.
  const ensureChat = () => { if (currentPage !== 'chat' && !chatDocked) navigate('chat'); };
  const commands = createCommands({
    togglePalette: () => setPaletteOpen((open) => !open),
    toggleShortcutsHelp: () => setShortcutsHelpOpen(!shortcutsHelpOpen),
    navigate,
    ensureChat,
    toggleChat,
    // Chat commands are bound to the project they were issued for; a chat page
    // showing another project drops them instead of running them there.
    issueChatCommand: (kind) => issueChatCommand(kind, activeProfile ?? 'gah')
  });
  // A queued chat command dies with the chat view that was meant to run it.
  const chatVisible = currentPage === 'chat' || chatDocked;
  const clearChatCommand = useUiStore((state) => state.clearChatCommand);
  useEffect(() => { if (!chatVisible) clearChatCommand(); }, [chatVisible, clearChatCommand]);
  const isMac = useMemo(() => isMacPlatform(), []);
  const when: CommandWhen = {
    turnRunning: chatTurnRunning,
    embedActive: embedContext !== null
  };
  useShortcuts({ commands, remaps: shortcutRemaps, when, isMac });
  const paletteBinding = useMemo(() => {
    const resolved = resolveBindings(commands, shortcutRemaps)['palette.open'];
    return resolved ? formatCombo(resolved, isMac) : null;
  }, [commands, shortcutRemaps, isMac]);
  const redispatch = ({ profile, repo, workId, backend }: { profile: string; repo: string; workId: string; backend: Parameters<typeof generateProviderInstanceId>[0] }) => sendMessage({
    type: 'session.start',
    requestId: `redispatch_${Date.now()}`,
    profile,
    providerKind: backend,
    instanceId: generateProviderInstanceId(backend, 0),
    repo,
    mode: 'fix',
    backend,
    target: workId,
  });
  const workDetail = (workId: string, onClose: () => void, inline = false) => (
    <WorkDetailDrawer workId={workId} profile={profileOverride ?? profile ?? 'gah'} connected={isConnected} sessions={sessions}
      onClose={onClose} onRedispatch={redispatch} inline={inline} />
  );
  const chat = (docked: boolean) => (
    <ManagerChatPage docked={docked} onNavigate={navigate} onOpenWork={setSelectedWorkId} />
  );

  const renderPage = () => {
    if (embedContext) {
      return (
        <Suspense fallback={<LoadingState label="Loading…" />}>
          <EmbedSurface context={embedContext} standalone onDismiss={() => setEmbedContext(null)} />
        </Suspense>
      );
    }
    switch (currentPage) {
      case 'nodes':
        return <NodesPage />;
      case 'work':
        return <WorkPage sessions={sessions} onSelectSession={setSelectedSession} onOpenWork={setSelectedWorkId} />;
      case 'kanban':
        return <KanbanPage deviceAgents={deviceAgents} onOpenWork={setSelectedWorkId} />;
      case 'telemetry':
        return <TelemetryPage />;
      case 'quota':
        return <QuotaPage />;
      case 'chat':
        return chat(false);
      case 'git':
        return <GitPage />;
      case 'planning':
        return <PlanningPage onNavigate={navigate} />;
      case 'agentpool':
        return <AgentsPage sessions={sessions} deviceAgents={deviceAgents} onNavigate={navigate} onWatchRun={watchRun} />;
      case 'overview':
      default:
        if (profiles.error && !profiles.data?.length) {
          return <ErrorState message={profiles.error} endpoint="/api/profiles" onRetry={() => void fetchProfiles({ force: true })} />;
        }
        if (!profiles.data) return <LoadingState label="Loading projects…" />;
        if (noProjects) return (
          <section className="card-padded mx-auto my-8 max-w-xl space-y-4" aria-labelledby="first-project">
            <h1 id="first-project" className="text-2xl font-semibold text-primary">Add your first project</h1>
            <p className="text-sm text-secondary">Import a Git repository or use a checkout already on this computer.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-primary" onClick={openImportProject}>Import from Git</button>
              <button type="button" className="btn-secondary" onClick={openCreateProject}>Use a local checkout</button>
            </div>
          </section>
        );
        return (
          <OverviewPage
            sessions={sessions}
            deviceAgents={deviceAgents}
            onWatchRun={watchRun}
            onNavigate={navigate}
            onOpenWork={openWorkInSidebar}
          />
        );
    }
  };

  function openImportProject() { requestAction('import'); expandChat(true); }
  function openCreateProject() { requestAction('create'); setSideView('profile'); }

  const isChatPage = currentPage === 'chat';

  return (
    <div className="app-shell flex h-dvh flex-col overflow-hidden bg-page">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 bg-card text-primary p-3 rounded-md">Skip to content</a>
      <PwaStatusBars connected={isConnected} />
      <SampleDataBanner />
      <GahUpdateBanner />
      <Navbar currentPage={currentPage} sideView={sideView} onPageChange={navigate} activityUnreadCount={activityUnreadCount}
        chatOpen={isChatPage || chatDocked} onChatToggle={toggleChat}
        onImportProject={openImportProject} onCreateProject={openCreateProject}
        actions={<><button type="button" id="command-palette-button" onClick={() => setPaletteOpen(true)} className="activity-bar-button hidden lg:flex" aria-label="Open command palette" title={paletteBinding ? `Command palette (${paletteBinding})` : 'Command palette'}><Command size={16} aria-hidden="true" /></button>{!noProjects && <WorkingNowMenu jobs={working.jobs} agents={working.agents} unavailable={statusUnavailable} onOpenBoard={() => navigate('kanban')} />}<SubscriptionUsageMenu subscriptions={subscriptions} busy={busySubscriptions} unavailable={Boolean(quota.error)} onOpenQuota={() => navigate('quota')} /><NotificationsMenu liveActivity={liveActivity} muted={sideView === 'events'} unreadCount={activityUnreadCount} revision={activityRevision} autoPopup={notificationPopups} /></>} />

      {/* Left to right: icon strip, sidebar view, main panel, chat sidebar. */}
      <div className="flex min-h-0 flex-1">
        <ActivityBar sideView={sideView} onToggle={(view) => setSideView(sideView === view ? null : view)} />

        {sideView && (
          <aside id="side-panel" aria-label={SIDE_VIEW_LABELS[sideView]}
            className={`side-panel min-w-0 flex-1 overflow-y-auto px-4 py-4 xl:flex-none xl:border-r xl:border-subtle ${sideDetailOpen || sideView === 'agents' ? 'xl:w-[clamp(28rem,40vw,44rem)]' : 'xl:w-[clamp(20rem,25vw,30rem)]'}`}>
            <Suspense fallback={<LoadingState label="Loading…" />}>
              {sideView === 'settings' ? <SettingsPage onOpenChat={() => navigate('chat')} /> : sideView === 'profile' ? <ProfilePanel /> : sideView === 'agents' ? <RunningAgentsPanel selectedRunId={sideRunId} onSelect={setSideRunId} onOpenWork={openWorkInSidebar} /> : sideView === 'issues' ? <IssuesPanel renderDetail={(workId, onBack) => workDetail(workId, onBack, true)} detailWorkId={sideWorkId} onSelectWork={setSideWorkId} onDetailChange={setSideDetailOpen} onOpenChat={() => navigate('chat')} /> : <EventsPage openedEventId={openedActivityId} />}
            </Suspense>
          </aside>
        )}

        <div className={`min-h-0 min-w-0 flex-1 flex-col ${sideView || chatDocked ? 'hidden xl:flex' : 'flex'} ${isChatPage ? '' : 'overflow-y-auto'}`}>
          <main id="main-content" tabIndex={-1} className={`mx-auto w-full max-w-[1400px] px-4 py-4 sm:px-6 sm:py-6 ${isChatPage ? 'chat-main flex min-h-0 flex-1 flex-col' : ''}`}>
            {isChatPage && (
              <button type="button" onClick={() => expandChat(false)} className="mb-2 hidden items-center gap-1.5 self-end text-xs text-secondary hover:text-primary xl:inline-flex">
                <PanelRight size={14} aria-hidden="true" />
                Dock chat to the side
              </button>
            )}
            {!isConnected && !isConnecting && sideView !== 'settings' && (
              <p role="status" className="mb-3 text-sm text-secondary">
                Disconnected. <button className="min-h-11 text-accent underline" onClick={() => setSideView('settings')}>Open connection settings</button>
              </p>
            )}
            {!isChatPage && <PageTabs currentPage={currentPage} onPageChange={navigate} />}
            <Suspense fallback={<LoadingState label="Loading page…" />}>{renderPage()}</Suspense>
          </main>
        </div>

        {chatDocked && !isChatPage && (
          <aside id="chat-panel" aria-label="Chat"
            className={`min-w-0 flex-1 flex-col px-3 py-2 [contain:layout] xl:w-[clamp(22rem,30vw,34rem)] xl:flex-none xl:border-l xl:border-subtle ${sideView ? 'hidden xl:flex' : 'flex'}`}>
            <div className="mb-2 flex shrink-0 items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">Chat</h2>
              <div className="flex items-center">
                <button type="button" onClick={() => expandChat(true)} className="activity-bar-button !h-8 !w-8" aria-label="Expand chat" title="Expand chat"><Maximize2 size={15} aria-hidden="true" /></button>
                <button type="button" onClick={() => setChatDocked(false)} className="activity-bar-button !h-8 !w-8" aria-label="Close chat" title="Close chat"><X size={16} aria-hidden="true" /></button>
              </div>
            </div>
            <Suspense fallback={<LoadingState label="Loading chat…" />}>{chat(true)}</Suspense>
          </aside>
        )}
      </div>

      {!embedContext && (
        <MobileBottomNav
          currentPage={currentPage}
          sideView={sideView}
          activeWorkersCount={working.jobs.length}
          unreadCount={activityUnreadCount}
          onNavigate={navigate}
          onOpenPalette={() => setPaletteOpen(true)}
        />
      )}

      {selectedSession && (
        <SessionDetailModal session={selectedSession} onClose={() => setSelectedSession(null)} />
      )}
      {selectedWorkId && workDetail(selectedWorkId, () => setSelectedWorkId(null))}
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} remaps={shortcutRemaps}
        when={when} embedActive={embedContext !== null} onOpenChat={ensureChat} />
      <ShortcutsHelpDialog open={shortcutsHelpOpen} onClose={() => setShortcutsHelpOpen(false)} commands={commands} remaps={shortcutRemaps} />
    </div>
  );
}
