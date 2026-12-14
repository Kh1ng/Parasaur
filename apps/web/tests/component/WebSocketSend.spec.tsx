import { expect, test } from '@playwright/experimental-ct-react';
import React from 'react';
import type { ClientMessage } from '@git-agent-harness/contracts';
import { WebSocketProvider } from '../../src/ws/WebSocketContext.js';
import { WebSocketSendProbe } from '../../src/test-utils/WebSocketSendProbe.js';

const MESSAGE: ClientMessage = { type: 'ping', requestId: 'r1', timestamp: 1 };

// A fake WebSocket whose open state the test controls, capturing sent frames.
async function installControllableSocket(page: import('@playwright/test').Page) {
  await page.evaluate(() => {
    const testWindow = window as typeof window & { __sockets: any[] };
    testWindow.__sockets = [];
    class FakeWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 0;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      sent: string[] = [];
      constructor() { testWindow.__sockets.push(this); }
      send(data: string) { this.sent.push(String(data)); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  });
}

test('sendMessage returns true and delivers the frame when the socket is open', async ({ mount, page }) => {
  await installControllableSocket(page);
  const component = await mount(<WebSocketProvider><WebSocketSendProbe message={MESSAGE} /></WebSocketProvider>);
  await page.evaluate(() => {
    const socket = (window as any).__sockets[0];
    socket.readyState = WebSocket.OPEN;
    socket.onopen();
  });
  await component.getByRole('button', { name: 'send' }).click();
  await expect(component.getByText('result:true')).toBeVisible();
  // The provider's own client.hello also goes out on open; the ping must be among the frames.
  expect(await page.evaluate(() => (window as any).__sockets[0].sent)).toContain(JSON.stringify(MESSAGE));
});

test('sendMessage returns false and sends nothing when the socket is not open', async ({ mount, page }) => {
  await installControllableSocket(page);
  const component = await mount(<WebSocketProvider><WebSocketSendProbe message={MESSAGE} /></WebSocketProvider>);
  // Socket stays CONNECTING: the send is declined, so pending diff comments
  // must be retained by the caller.
  await component.getByRole('button', { name: 'send' }).click();
  await expect(component.getByText('result:false')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__sockets[0].sent)).toEqual([]);
});

test('the server advertises quoted diff context in its welcome; an older server does not', async ({ mount, page }) => {
  await installControllableSocket(page);
  const component = await mount(<WebSocketProvider><WebSocketSendProbe message={MESSAGE} /></WebSocketProvider>);
  const welcome = (extra: Record<string, unknown>) => page.evaluate((fields) => {
    const socket = (window as any).__sockets.at(-1);
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    socket.onmessage({ data: JSON.stringify({ type: 'server.welcome', serverVersion: 'x', serverProviderCatalog: { providers: [] }, sessions: [], providers: {}, ...fields }) });
  }, extra);
  await welcome({});
  await expect(component.getByText('quoted:false')).toBeVisible();
  await welcome({ chatQuotedContext: true });
  await expect(component.getByText('quoted:true')).toBeVisible();
});
