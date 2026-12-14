import { useEffect, useRef, useState } from 'react';
import { Columns, Play, Plus, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { ClientMessage, ServerMessage, WorkspaceScript } from '@git-agent-harness/contracts';
import { useWebSocket } from '../ws/WebSocketContext.js';
import { gahApi, randomRequestKey } from '../api/client.js';
import { MobileTerminalKeys } from './MobileTerminalKeys.js';

// The server attaches each socket once per shell, even if multiple panel
// effects open it. Keep the attachment until the last panel releases it.
type TerminalOwnership = { mounts: number; terminalIds: Set<string> };
const panelsBySocket = new WeakMap<WebSocket, Map<string, TerminalOwnership>>();

interface TerminalTab {
  id: string;
  label: string;
  initialCommand?: string;
}

const MAX_TABS = 4;

/** Single xterm pane attached to one `(profile, sessionId, tabId)` shell. */
function TerminalPane({
  profile,
  sessionId,
  tabId,
  initialCommand,
  onRegisterSender
}: {
  profile: string;
  sessionId: string;
  tabId: string;
  initialCommand?: string;
  onRegisterSender?: (fn: ((data: string) => void) | null) => void;
}) {
  const { socket } = useWebSocket();
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<string | null>('Connecting…');
  const [generation, setGeneration] = useState(0);
  const endShell = useRef<(() => void) | null>(null);
  const sendInput = useRef<((data: string) => void) | null>(null);

  useEffect(() => {
    if (!socket || !host.current) return;
    const term = new Terminal({ cursorBlink: true, fontSize: 12, scrollback: 5000, convertEol: false });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();

    const key = tabId === 'main'
      ? JSON.stringify([profile, sessionId])
      : JSON.stringify([profile, sessionId, tabId]);
    const panels = panelsBySocket.get(socket) ?? new Map<string, TerminalOwnership>();
    panelsBySocket.set(socket, panels);
    const ownership = panels.get(key) ?? { mounts: 0, terminalIds: new Set<string>() };
    panels.set(key, ownership);
    ownership.mounts++;

    let mounted = true;
    let pendingOpen: string | null = null;
    let terminalId: string | null = null;
    let reattach: ReturnType<typeof setTimeout> | undefined;
    const send = (message: ClientMessage) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    endShell.current = () => { if (terminalId) send({ type: 'terminal.close', terminalId }); };
    const sendToTerm = (data: string) => {
      if (terminalId) send({ type: 'terminal.input', terminalId, data });
      term.focus();
    };
    sendInput.current = sendToTerm;
    onRegisterSender?.(sendToTerm);
    setStatus('Connecting…');
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(event.data) as ServerMessage;
      if ((message.type === 'terminal.opened' || message.type === 'error') && pendingOpen && message.requestId === pendingOpen) {
        pendingOpen = null;
        if (!mounted) stopListening();
        if (message.type === 'terminal.opened') {
          const owner = panels.get(key);
          if (owner) owner.terminalIds.add(message.terminalId);
          else send({ type: 'terminal.detach', terminalId: message.terminalId });
          if (mounted) {
            terminalId = message.terminalId;
            term.reset();
            term.write(message.scrollback);
            setStatus(null);
          }
        } else if (mounted) {
          setStatus(message.error);
        }
        return;
      }
      if (!mounted) return;
      if (message.type === 'terminal.exited' || message.type === 'terminal.detached') {
        ownership.terminalIds.delete(message.terminalId);
      }
      if (message.type === 'terminal.output' && message.terminalId === terminalId) {
        term.write(message.data);
      } else if (message.type === 'terminal.exited' && message.terminalId === terminalId) {
        terminalId = null;
        setStatus('Shell ended.');
      } else if (message.type === 'terminal.detached' && message.terminalId === terminalId) {
        // This tab fell behind the shell's output; catch up from the scrollback.
        terminalId = null;
        setStatus('Catching up…');
        reattach = setTimeout(open, 1000);
      }
    };
    const stopListening = () => {
      pendingOpen = null;
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', stopListening);
    };
    const open = () => {
      if (socket.readyState !== WebSocket.OPEN || pendingOpen) return;
      pendingOpen = `terminal-${randomRequestKey()}`;
      send({
        type: 'terminal.open',
        requestId: pendingOpen,
        profile,
        sessionId,
        ...(tabId !== 'main' ? { tabId } : {}),
        ...(initialCommand ? { initialCommand } : {}),
        cols: term.cols,
        rows: term.rows
      });
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', stopListening);
    open();

    const input = term.onData((data) => { if (terminalId) send({ type: 'terminal.input', terminalId, data }); });
    const resize = term.onResize(({ cols, rows }) => { if (terminalId) send({ type: 'terminal.resize', terminalId, cols, rows }); });
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host.current);

    return () => {
      mounted = false;
      onRegisterSender?.(null);
      observer.disconnect();
      clearTimeout(reattach);
      endShell.current = null;
      sendInput.current = null;
      input.dispose();
      resize.dispose();
      term.dispose();
      if (--ownership.mounts === 0) {
        panels.delete(key);
        for (const id of ownership.terminalIds) send({ type: 'terminal.detach', terminalId: id });
      }
      // An in-flight open still needs its reply or the socket's close event.
      if (!pendingOpen || socket.readyState !== WebSocket.OPEN) stopListening();
    };
  }, [socket, profile, sessionId, tabId, initialCommand, generation]);

  return (
    <div className="flex flex-1 min-h-0 min-w-0 flex-col gap-2">
      <div className="relative flex-1 min-h-0">
        <div ref={host} className="h-full min-h-[12rem] w-full overflow-hidden rounded-md bg-black p-1" />
        {status && (
          <p role="status" className="absolute bottom-2 left-2 right-2 rounded bg-card/90 px-2 py-1 text-xs text-secondary">
            {status}
          </p>
        )}
      </div>
      <MobileTerminalKeys disabled={status !== null} onKey={(seq) => sendInput.current?.(seq)} />
      {status === 'Shell ended.' ? (
        <button type="button" onClick={() => setGeneration((n) => n + 1)} className="btn-secondary text-xs self-start">Start a new shell</button>
      ) : (
        <button type="button" onClick={() => endShell.current?.()} className="btn-secondary text-xs self-start" title="Kill the shell for everyone attached to it">End shell</button>
      )}
    </div>
  );
}

/** Multi-tab & split persistent worktree terminal panel (Orca parity).
 * Supports named workspace script buttons from `.parasaur/workspace.yaml` / `orca.yaml`,
 * up to 4 concurrent persistent tabs per session, and side-by-side split view. */
export function TerminalPanel({
  profile,
  sessionId,
  onRegisterInput
}: {
  profile: string;
  sessionId: string;
  /** Optional callback giving a parent (e.g. mobile quick-key bar) direct access to the active pane's input. */
  onRegisterInput?: (fn: ((data: string) => void) | null) => void;
}) {
  const [tabs, setTabs] = useState<TerminalTab[]>([{ id: 'main', label: 'Shell 1' }]);
  const [activeTabId, setActiveTabId] = useState('main');
  const [splitView, setSplitView] = useState(false);
  const [scripts, setScripts] = useState<WorkspaceScript[]>([]);

  useEffect(() => {
    setTabs([{ id: 'main', label: 'Shell 1' }]);
    setActiveTabId('main');
    setSplitView(false);
  }, [profile, sessionId]);

  useEffect(() => {
    let cancelled = false;
    gahApi.getWorkspaceConfig(profile)
      .then((cfg) => { if (!cancelled) setScripts(cfg.scripts); })
      .catch(() => { if (!cancelled) setScripts([]); });
    return () => { cancelled = true; };
  }, [profile]);

  const addTab = () => {
    if (tabs.length >= MAX_TABS) return;
    const nextIndex = tabs.length + 1;
    const id = `tab-${Date.now().toString(36)}`;
    setTabs((prev) => [...prev, { id, label: `Shell ${nextIndex}` }]);
    setActiveTabId(id);
  };

  const closeTab = (id: string) => {
    if (tabs.length <= 1) return;
    const remaining = tabs.filter((t) => t.id !== id);
    setTabs(remaining);
    if (activeTabId === id) setActiveTabId(remaining[0].id);
    if (remaining.length < 2) setSplitView(false);
  };

  const runScript = (script: WorkspaceScript) => {
    const safeId = `script-${script.name.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 48)}`;
    const existing = tabs.find((t) => t.id === safeId);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    if (tabs.length >= MAX_TABS) return;
    setTabs((prev) => [...prev, { id: safeId, label: script.name, initialCommand: script.command }]);
    setActiveTabId(safeId);
  };

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const secondaryTab = splitView && tabs.length >= 2
    ? tabs.find((t) => t.id !== activeTab.id) ?? null
    : null;

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-2" data-testid="terminal-panel">
      <div className="flex flex-wrap items-center gap-1 border-b border-subtle pb-1.5">
        <div role="tablist" aria-label="Terminal tabs" className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {tabs.map((tab) => {
            const active = tab.id === activeTab.id;
            return (
              <div
                key={tab.id}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
                  active ? 'border-accent/50 bg-accent/15 text-primary' : 'border-subtle bg-raised text-secondary'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTabId(tab.id)}
                  className="font-medium"
                >
                  {tab.label}
                </button>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    onClick={() => closeTab(tab.id)}
                    aria-label={`Close ${tab.label}`}
                    className="rounded p-0.5 text-muted hover:text-primary"
                  >
                    <X size={10} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
          {tabs.length < MAX_TABS && (
            <button
              type="button"
              onClick={addTab}
              aria-label="New terminal tab"
              title="Open another terminal tab in this worktree"
              className="inline-flex items-center gap-0.5 rounded-md border border-subtle px-1.5 py-0.5 text-[11px] text-secondary hover:bg-overlay/5 hover:text-primary"
            >
              <Plus size={11} aria-hidden="true" />
              Tab
            </button>
          )}
          {tabs.length >= 2 && (
            <button
              type="button"
              onClick={() => setSplitView((v) => !v)}
              aria-pressed={splitView}
              aria-label="Toggle split terminal"
              title="Toggle side-by-side split view"
              className={`hidden sm:inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] ${
                splitView ? 'border-accent bg-accent/15 text-accent' : 'border-subtle text-secondary hover:bg-overlay/5'
              }`}
            >
              <Columns size={11} aria-hidden="true" />
              Split
            </button>
          )}
        </div>
        {scripts.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" aria-label="Workspace scripts">
            {scripts.slice(0, 5).map((script) => (
              <button
                key={script.name}
                type="button"
                onClick={() => runScript(script)}
                disabled={tabs.length >= MAX_TABS && !tabs.some((t) => t.label === script.name)}
                title={`Run "${script.command}" in a dedicated tab`}
                className="inline-flex items-center gap-1 rounded-md border border-subtle bg-raised px-2 py-0.5 text-[11px] text-secondary hover:border-accent/40 hover:text-primary disabled:opacity-40"
              >
                <Play size={10} aria-hidden="true" />
                {script.name}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className={`grid min-h-0 flex-1 gap-2 ${secondaryTab ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
        <TerminalPane
          key={`${profile}:${sessionId}:${activeTab.id}`}
          profile={profile}
          sessionId={sessionId}
          tabId={activeTab.id}
          initialCommand={activeTab.initialCommand}
          onRegisterSender={onRegisterInput}
        />
        {secondaryTab && (
          <TerminalPane
            key={`${profile}:${sessionId}:${secondaryTab.id}`}
            profile={profile}
            sessionId={sessionId}
            tabId={secondaryTab.id}
            initialCommand={secondaryTab.initialCommand}
          />
        )}
      </div>
    </div>
  );
}
