import { useGahStore } from '../store/gahStore.js';
import { coordinatorWebSocketProtocols, TOKEN_CHANGED_EVENT } from '../api/coordinatorToken.js';
import { createContext, useContext, useEffect, useState, useCallback, useRef, ReactNode } from 'react';
import { useUiStore } from '../store/uiStore.js';
import { useSessionOutputStore } from './sessionOutputStore.js';
import type {
  ServerMessage,
  ClientMessage,
  Session,
  ProviderInstance,
  ServerProviderCatalog,
  ProviderStatus,
  ProviderInstanceId,
  MergeRequest,
  AvailabilityScope,
  Blocker,
  StatusError,
  RecentLedgerSummary,
  ControllerActivity,
  DependencyBlocker,
  ActivityEvent
} from '@git-agent-harness/contracts';
import { notifiableActivity } from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';
import { webSocketUrl } from './webSocketUrl.js';
import { deliverSystemNotification, mergeActivityEvents } from '../lib/activityNotifications.js';

export interface WebSocketInboxEntry {
  /** Monotonic for this provider lifetime, including across reconnects. */
  id: number;
  message: ServerMessage;
}

type WebSocketContextType = {
  socket: WebSocket | null;
  isConnected: boolean;
  isConnecting: boolean;
  error: string | null;
  /** Bounded inbox. Consumers advance by entry id, never array position,
   * because older entries are evicted from the front. */
  messages: WebSocketInboxEntry[];
  sessions: Session[];
  providers: ProviderInstance[];
  providerStatuses: Record<ProviderInstanceId, ProviderStatus>;
  serverProviderCatalog: ServerProviderCatalog | null;
  // TICKET-157: per-backend "configured for this profile" signal.
  backendConfigured: Record<string, boolean>;
  serverVersion: string | null;
  trustedLanMode: boolean;
  /** The server accepts `quotedContext` on chat sends (diff comments). */
  chatQuotedContext: boolean;
  /** The server lets this socket open terminals (owner, central, addon installed). */
  terminalAvailable: boolean;
  profile: string | null;
  mergeRequests: MergeRequest[];
  availability: AvailabilityScope[];
  blockers: Blocker[];
  constraints: Blocker[];
  dependencyBlockers: DependencyBlocker[];
  errors: StatusError[];
  recentLedger: RecentLedgerSummary | null;
  controllerActivity: ControllerActivity[];
  activityEvents: ActivityEvent[];
  liveActivity: ActivityEvent | null;
  /** Unread notifications across profiles, as the server counts them. */
  activityUnreadCount: number;
  activitySyncedAt: number | null;
  /** Changes whenever a notification arrives or changes (read, receipts);
   * the Notifications view refetches on it. */
  activityRevision: number;
  /** Increments each time the socket re-establishes a connection after
   * having previously been connected (i.e. actual reconnects, not the
   * initial connect on mount). Pages use this to re-trigger a fresh REST
   * pull of whatever they depend on -- a dropped/restored connection
   * would otherwise leave a panel stale until its own timer or a manual
   * refresh fires. See useWsReconnectRefresh. */
  reconnectSeq: number;
  /** True when the message was enqueued on an open socket. */
  sendMessage: (message: ClientMessage) => boolean;
  reconnect: () => void;
  disconnect: () => void;
};

const WebSocketContext = createContext<WebSocketContextType | undefined>(undefined);
const MAX_INBOX_MESSAGES = 100;
const CONNECTION_TIMEOUT_MS = 15_000;

// Explicit socket URLs remain authoritative for desktop and development.
function getWebSocketUrl(profile?: string | null): string {
  const override = (import.meta as unknown as { env: { VITE_WS_URL?: string } }).env?.VITE_WS_URL;
  return webSocketUrl(window.location, override, profile);
}

export function WebSocketProvider({ children }: { children: ReactNode }) {
  const profileOverride = useUiStore((state) => state.profileOverride);
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<WebSocketInboxEntry[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [providers, setProviders] = useState<ProviderInstance[]>([]);
  const [providerStatuses, setProviderStatuses] = useState<Record<ProviderInstanceId, ProviderStatus>>({});
  const [serverProviderCatalog, setServerProviderCatalog] = useState<ServerProviderCatalog | null>(null);
  // TICKET-157: per-backend "configured for this profile" signal from
  // `configured_backend_path()`. Maps backend name -> configured bool.
  const [backendConfigured, setBackendConfigured] = useState<Record<string, boolean>>({});
  const [trustedLanMode, setTrustedLanMode] = useState(false);
  const [chatQuotedContext, setChatQuotedContext] = useState(false);
  const [terminalAvailable, setTerminalAvailable] = useState(false);
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const [profile, setProfile] = useState<string | null>(null);
  const [mergeRequests, setMergeRequests] = useState<MergeRequest[]>([]);
  const [availability, setAvailability] = useState<AvailabilityScope[]>([]);
  const [blockers, setBlockers] = useState<Blocker[]>([]);
  const [constraints, setConstraints] = useState<Blocker[]>([]);
  const [dependencyBlockers, setDependencyBlockers] = useState<DependencyBlocker[]>([]);
  const [errors, setErrors] = useState<StatusError[]>([]);
  const [recentLedger, setRecentLedger] = useState<RecentLedgerSummary | null>(null);
  const [controllerActivity, setControllerActivity] = useState<ControllerActivity[]>([]);
  const [activityEvents, setActivityEvents] = useState<ActivityEvent[]>([]);
  const [liveActivity, setLiveActivity] = useState<ActivityEvent | null>(null);
  const [activityUnreadCount, setActivityUnreadCount] = useState(0);
  const [activitySyncedAt, setActivitySyncedAt] = useState<number | null>(null);
  const [activityCursor, setActivityCursor] = useState<string | null>(null);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);
  const connectionCleanupRef = useRef<(() => void) | null>(null);
  const refreshOnConnectRef = useRef(false);
  const nextMessageIdRef = useRef(0);
  const activityIdsRef = useRef(new Set<string>());
  const activityCursorRef = useRef<string | null>(null);

  const activityProfile = profileOverride ?? profile ?? 'gah';
  const [activityRevision, setActivityRevision] = useState(0);
  useEffect(() => {
    activityIdsRef.current.clear();
    setActivityEvents([]);
    setLiveActivity(null);
    setActivitySyncedAt(null);
    setActivityCursor(null);
  }, [profileOverride]);
  // The cursor lives only as long as the events before it: a reconnect resumes
  // after it, a page load starts empty and asks for the bounded tail.
  useEffect(() => { activityCursorRef.current = activityCursor; }, [activityCursor]);
  useEffect(() => {
    let cancelled = false;
    const refreshActivity = async () => {
      try {
        const activity = await gahApi.getControllerActivity({ profile: activityProfile, since: '24h' });
        if (!cancelled) setControllerActivity(activity);
      } catch {
        // Status/event fetches remain available; activity is supplementary.
      }
    };
    // A hidden tab shows nothing, so it does not ask. It asks again as soon as it is shown.
    const refreshIfShown = () => { if (document.visibilityState !== 'hidden') void refreshActivity(); };
    refreshIfShown();
    const timer = window.setInterval(refreshIfShown, 5000);
    document.addEventListener('visibilitychange', refreshIfShown);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfShown);
    };
  }, [activityProfile]);

  const connect = useCallback(() => {
    connectionCleanupRef.current?.();
    connectionCleanupRef.current = null;
    socketRef.current = null;
    setSocket(null);
    setIsConnected(false);
    setIsConnecting(true);
    setError(null);

    try {
      const newSocket = new WebSocket(getWebSocketUrl(profileOverride), coordinatorWebSocketProtocols());

      // A stalled handshake must release Connecting so the normal retry can run.
      const connectionTimeout = setTimeout(() => {
        if (newSocket.readyState !== WebSocket.CONNECTING) return;
        connectionCleanupRef.current?.();
        connectionCleanupRef.current = null;
        setIsConnecting(false);
        setError('Connection timed out. Retrying…');
      }, CONNECTION_TIMEOUT_MS);

      newSocket.onopen = () => {
        clearTimeout(connectionTimeout);
        setIsConnected(true);
        setIsConnecting(false);
        setError(null);
        setSocket(newSocket);
        socketRef.current = newSocket;

        if (refreshOnConnectRef.current) {
          setReconnectSeq((n) => n + 1);
        }
        refreshOnConnectRef.current = true;

        newSocket.send(JSON.stringify({
          type: 'client.hello' as const,
          clientVersion: '0.1.0',
          profile: profileOverride ?? undefined,
          activityCursor: activityCursorRef.current ?? undefined,
          capabilities: {
            supportsCapacityWaitActivity: true,
            supportsTerminal: true,
            supportsNotifications: true,
            version: '0.1.0'
          }
        }));
      };

      newSocket.onclose = () => {
        clearTimeout(connectionTimeout);
        setIsConnected(false);
        setIsConnecting(false);
        setSocket(null);
        socketRef.current = null;
      };

      newSocket.onerror = (errorEvent: Event) => {
        const errorMessage = 'message' in errorEvent && typeof errorEvent.message === 'string' ? errorEvent.message : 'WebSocket connection error';
        setError(errorMessage);
        setIsConnecting(false);
      };

      newSocket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data) as ServerMessage;

          // Per-line session output goes to its own bounded store (see
          // sessionOutputStore.ts); routing it through the inbox would
          // re-render every consumer per line and push out the messages
          // the inbox exists for.
          if (message.type === 'session.stdout' || message.type === 'session.stderr') {
            useSessionOutputStore.getState().append(message.sessionId, message.type === 'session.stdout' ? 'stdout' : 'stderr', message.data);
            return;
          }

          // Terminal traffic is read by TerminalPanel from the socket itself.
          if (message.type === 'terminal.output' || message.type === 'terminal.exited' || message.type === 'terminal.opened' || message.type === 'terminal.detached') return;

          const entry = { id: ++nextMessageIdRef.current, message };
          setMessages(prev => [...prev.slice(-(MAX_INBOX_MESSAGES - 1)), entry]);

          switch (message.type) {
            case 'workers.snapshot': {
              const current = useGahStore.getState().status;
              if (current.data?.profile.profile === message.profile) useGahStore.setState({ status: { ...current, data: { ...current.data, running_workers: message.workers } } });
              break;
            }
            case 'activity.replay': {
              setActivitySyncedAt(Date.now());
              const fresh = message.events.filter((item) => !activityIdsRef.current.has(item.id));
              for (const item of fresh) activityIdsRef.current.add(item.id);
              if (fresh.length > 0) setActivityEvents((current) => mergeActivityEvents(current, fresh));
              const last = message.events.at(-1);
              if (last) setActivityCursor(last.id);
              break;
            }

            case 'activity.event':
              if (!activityIdsRef.current.has(message.event.id)) {
                activityIdsRef.current.add(message.event.id);
                setActivityEvents((current) => mergeActivityEvents(current, [message.event]));
                if (notifiableActivity(message.event)) setActivityRevision((revision) => revision + 1);
                setLiveActivity(message.event);
                setActivityCursor(message.event.id);
                deliverSystemNotification(message.event);
              }
              break;

            case 'activity.updated':
              if (activityIdsRef.current.has(message.event.id)) {
                setActivityEvents((current) => mergeActivityEvents(current, [message.event]));
              }
              setActivityRevision((revision) => revision + 1);
              break;

            case 'activity.unread':
              setActivityUnreadCount(message.count);
              break;

            case 'server.welcome':
              setServerVersion(message.serverVersion);
              setTrustedLanMode(message.trustedLanMode === true);
              setChatQuotedContext(message.chatQuotedContext === true);
              setTerminalAvailable(message.terminalAvailable === true);
              setServerProviderCatalog(message.serverProviderCatalog);
              setSessions(message.sessions);
              useSessionOutputStore.getState().sessionsReplaced(message.sessions);
              setProviderStatuses(message.providers);

              if (message.serverProviderCatalog?.providers) {
                setProviders(message.serverProviderCatalog.providers);
              }

              if (message.profile !== undefined) setProfile(message.profile);
              if (message.mergeRequests !== undefined) setMergeRequests(message.mergeRequests);
              if (message.availability !== undefined) setAvailability(message.availability);
              if (message.blockers !== undefined) setBlockers(message.blockers);
              if (message.constraints !== undefined) setConstraints(message.constraints);
              if (message.dependencyBlockers !== undefined) setDependencyBlockers(message.dependencyBlockers);
              if (message.errors !== undefined) setErrors(message.errors);
              if (message.recentLedger !== undefined) setRecentLedger(message.recentLedger);
              if (message.backendConfigured !== undefined) setBackendConfigured(message.backendConfigured);
              break;

            case 'session.started':
            case 'session.stopped':
            case 'session.status':
              setSessions(prev => {
                const existingIndex = prev.findIndex(s => s.id === message.session.id);
                if (existingIndex >= 0) {
                  return [
                    ...prev.slice(0, existingIndex),
                    message.session,
                    ...prev.slice(existingIndex + 1)
                  ];
                }
                return [...prev, message.session];
              });
              useSessionOutputStore.getState().sessionChanged(message.session);
              break;

            case 'provider.statusChanged':
              setProviderStatuses(prev => ({
                ...prev,
                [message.instanceId]: message.status
              }));
              break;

            case 'provider.listUpdated':
              setProviderStatuses(message.providers);
              break;

            case 'server.ping':
              break;

          }
        } catch (error) {
          console.error('Failed to parse WebSocket message:', error);
        }
      };

      const keepaliveInterval = setInterval(() => {
        if (newSocket.readyState === WebSocket.OPEN) {
          newSocket.send(JSON.stringify({
            type: 'ping' as const,
            requestId: `ping_${Date.now()}`,
            timestamp: Date.now()
          }));
        }
      }, 30000);

      connectionCleanupRef.current = () => {
        clearTimeout(connectionTimeout);
        clearInterval(keepaliveInterval);
        newSocket.onopen = null;
        newSocket.onclose = null;
        newSocket.onerror = null;
        newSocket.onmessage = null;
        if (newSocket.readyState === WebSocket.OPEN || newSocket.readyState === WebSocket.CONNECTING) {
          newSocket.close();
        }
      };

    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setIsConnecting(false);
    }
  }, [profileOverride]);

  const sendMessage = useCallback((message: ClientMessage): boolean => {
    const current = socketRef.current;
    if (current && current.readyState === WebSocket.OPEN) {
      try {
        current.send(JSON.stringify(message));
        return true;
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error));
        return false;
      }
    }
    setError('Not connected to server');
    return false;
  }, []);

  const reconnect = useCallback(() => {
    if (socketRef.current) {
      socketRef.current.close();
      setSocket(null);
      socketRef.current = null;
    }
    setIsConnected(false);
    setIsConnecting(true);
    connect();
  }, [connect]);

  const disconnect = useCallback(() => {
    if (socketRef.current) {
      socketRef.current.close();
      setSocket(null);
      socketRef.current = null;
      setIsConnected(false);
    }
  }, []);

  useEffect(() => {
    const credentialChanged = () => {
      // Panels may already show 401s before the first authorized connection.
      refreshOnConnectRef.current = true;
      reconnect();
    };
    window.addEventListener(TOKEN_CHANGED_EVENT, credentialChanged);
    return () => window.removeEventListener(TOKEN_CHANGED_EVENT, credentialChanged);
  }, [reconnect]);

  // Output belongs to this provider's lifetime, as its other state does.
  useEffect(() => () => useSessionOutputStore.getState().clear(), []);

  useEffect(() => {
    connect();
    return () => {
      connectionCleanupRef.current?.();
      connectionCleanupRef.current = null;
    };
  }, [connect]);

  useEffect(() => {
    if (!isConnected && !isConnecting && socket === null) {
      const timer = setTimeout(() => {
        reconnect();
      }, 5000);

      return () => clearTimeout(timer);
    }
  }, [isConnected, isConnecting, error, socket, reconnect]);

  const value: WebSocketContextType = {
    socket,
    isConnected,
    isConnecting,
    error,
    messages,
    sessions,
    providers,
    providerStatuses,
    serverProviderCatalog,
    backendConfigured,
    serverVersion,
    trustedLanMode,
    chatQuotedContext,
    terminalAvailable,
    profile,
    mergeRequests,
    availability,
    blockers,
    constraints,
    dependencyBlockers,
    errors,
    recentLedger,
    controllerActivity,
    activityEvents,
    liveActivity,
    activityUnreadCount,
    activitySyncedAt,
    activityRevision,
    reconnectSeq,
    sendMessage,
    reconnect,
    disconnect
  };

  return (
    <WebSocketContext.Provider value={value}>
      {children}
    </WebSocketContext.Provider>
  );
}

export function useWebSocket() {
  const context = useContext(WebSocketContext);
  if (context === undefined) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
}
