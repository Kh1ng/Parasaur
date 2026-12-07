import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { ClientMessage, ServerMessage } from '@git-agent-harness/contracts';
import { useWebSocket } from '../ws/WebSocketContext.js';
import { randomRequestKey } from '../api/client.js';

/** A shell in the chat session's workspace on the node serving this page.
 * Output bypasses the shared inbox: this panel reads its own socket events.
 * Each (re)connect reattaches to the same server-side shell and redraws its
 * retained scrollback. */
export function TerminalPanel({ profile, sessionId }: { profile: string; sessionId: string }) {
  const { socket } = useWebSocket();
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<string | null>('Connecting…');
  const [generation, setGeneration] = useState(0);
  const endShell = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!socket || !host.current) return;
    const term = new Terminal({ cursorBlink: true, fontSize: 12, scrollback: 5000, convertEol: false });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();

    const requestId = `terminal-${randomRequestKey()}`;
    let terminalId: string | null = null;
    const send = (message: ClientMessage) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    endShell.current = () => { if (terminalId) send({ type: 'terminal.close', terminalId }); };
    setStatus('Connecting…');
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(event.data) as ServerMessage;
      if (message.type === 'terminal.opened' && message.requestId === requestId) {
        terminalId = message.terminalId;
        term.reset();
        term.write(message.scrollback);
        setStatus(null);
      } else if (message.type === 'error' && message.requestId === requestId) {
        setStatus(message.error);
      } else if (message.type === 'terminal.output' && message.terminalId === terminalId) {
        term.write(message.data);
      } else if (message.type === 'terminal.exited' && message.terminalId === terminalId) {
        terminalId = null;
        setStatus('Shell ended.');
      }
    };
    socket.addEventListener('message', onMessage);
    send({ type: 'terminal.open', requestId, profile, sessionId, cols: term.cols, rows: term.rows });

    const input = term.onData((data) => { if (terminalId) send({ type: 'terminal.input', terminalId, data }); });
    const resize = term.onResize(({ cols, rows }) => { if (terminalId) send({ type: 'terminal.resize', terminalId, cols, rows }); });
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host.current);

    return () => {
      // Unmount detaches; the shell keeps running until closed or archived.
      observer.disconnect();
      endShell.current = null;
      input.dispose();
      resize.dispose();
      socket.removeEventListener('message', onMessage);
      term.dispose();
    };
  }, [socket, profile, sessionId, generation]);

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-2">
      <div className="relative flex-1 min-h-0">
        <div ref={host} className="h-full min-h-[12rem] w-full overflow-hidden rounded-md bg-black p-1" />
        {status && (
          <p role="status" className="absolute bottom-2 left-2 right-2 rounded bg-card/90 px-2 py-1 text-xs text-secondary">
            {status}
          </p>
        )}
      </div>
      {status === 'Shell ended.' ? (
        <button type="button" onClick={() => setGeneration((n) => n + 1)} className="btn-secondary text-xs self-start">Start a new shell</button>
      ) : (
        <button type="button" onClick={() => endShell.current?.()} className="btn-secondary text-xs self-start" title="Kill the shell for everyone attached to it">End shell</button>
      )}
    </div>
  );
}
