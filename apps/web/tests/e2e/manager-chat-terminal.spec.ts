import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import type { ClientMessage, ServerMessage } from '@git-agent-harness/contracts';

const terminalId = 'fixture-terminal';
const chatUrl = '/?page=chat&profile=fixture&chat=mock-session-1';

async function routeTerminal(page: Page, autoOpen = false) {
  const opens: { socket: WebSocketRoute; requestId: string }[] = [];
  const detaches: string[] = [];
  const reply = ({ socket, requestId }: (typeof opens)[number]) => {
    socket.send(JSON.stringify({ type: 'terminal.opened', requestId, terminalId, scrollback: '' } satisfies ServerMessage));
  };
  await page.routeWebSocket('**/ws**', (socket) => {
    const server = socket.connectToServer();
    server.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as ServerMessage;
      socket.send(message.type === 'server.welcome' ? JSON.stringify({ ...message, terminalAvailable: true }) : raw);
    });
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as ClientMessage;
      if (message.type === 'terminal.open' && message.requestId) {
        const open = { socket, requestId: message.requestId };
        opens.push(open);
        if (autoOpen) reply(open);
      } else if (message.type === 'terminal.detach') detaches.push(message.terminalId);
      else server.send(raw);
    });
  });
  return { opens, detaches, reply };
}

async function openTool(page: Page, name: string | RegExp) {
  await page.getByRole('button', { name: 'Chat tools', exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

test.beforeEach(async ({ page, request }) => {
  const mock = process.env.PARASAUR_MOCK_BASE_URL ?? 'http://127.0.0.1:3774';
  expect((await request.post(`${mock}/api/mock/scenario`, { data: { name: 'normal' } })).ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('late opens preserve the visible panel and detach after it closes', async ({ page }) => {
  const { opens, detaches, reply } = await routeTerminal(page);
  const closeTerminal = page.getByRole('button', { name: 'Close terminal panel' });
  await page.goto(chatUrl);
  await openTool(page, 'Terminal');
  await expect.poll(() => opens.length).toBe(2); // StrictMode replays the mount.
  await closeTerminal.click();
  await openTool(page, 'Terminal');
  await expect.poll(() => opens.length).toBe(4);

  opens.forEach(reply);
  await expect(page.getByText('Connecting…', { exact: true })).toHaveCount(0);
  await closeTerminal.click();
  await expect.poll(() => detaches).toEqual([terminalId]);
});

test('finished opens and closed sockets release terminal message listeners', async ({ page }) => {
  await page.addInitScript(() => {
    const listeners = new Map<WebSocket, Set<EventListenerOrEventListenerObject | null>>();
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (type === 'message' && this instanceof WebSocket && new URL(this.url).pathname === '/ws' && listener !== this.onmessage) {
        const attached = listeners.get(this) ?? new Set<EventListenerOrEventListenerObject | null>();
        attached.add(listener);
        listeners.set(this, attached);
      }
      add.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      if (type === 'message' && this instanceof WebSocket) listeners.get(this)?.delete(listener);
      remove.call(this, type, listener, options);
    };
    Object.assign(window, { countTerminalListeners: () => [...listeners.values()].reduce((total, attached) => total + attached.size, 0) });
  });

  const listenerCount = () => page.evaluate(() => (window as Window & { countTerminalListeners?: () => number }).countTerminalListeners?.());
  const { opens } = await routeTerminal(page);
  const closeTerminal = page.getByRole('button', { name: 'Close terminal panel' });
  await page.goto(chatUrl);
  await openTool(page, 'Terminal');
  await expect.poll(() => opens.length).toBe(2);
  for (const { socket, requestId } of opens) {
    socket.send(JSON.stringify({ type: 'error', requestId, error: 'Shell unavailable' } satisfies ServerMessage));
  }
  await expect(page.getByRole('status').filter({ hasText: 'Shell unavailable' })).toBeVisible();
  await closeTerminal.click();
  await expect.poll(listenerCount).toBe(0);

  await openTool(page, 'Terminal');
  await expect.poll(() => opens.length).toBe(4);
  await closeTerminal.click();
  await expect.poll(listenerCount).toBe(2);
  await opens[3].socket.close();
  await expect.poll(listenerCount).toBe(0);
});

test('terminal keeps desktop chat in the first row, survives reconnect, and hides on archive', async ({ page }) => {
  const { opens } = await routeTerminal(page, true);
  let archived = false;
  await page.route('**/api/manager-chat/sessions?**', async (route) => {
    if (!archived) return route.continue();
    const response = await route.fetch();
    const { sessions } = await response.json() as { sessions: { id: string }[] };
    await route.fulfill({
      response,
      json: { sessions: sessions.map((session) => session.id === 'mock-session-1'
        ? { ...session, archivedAt: Date.now(), outcome: 'archived' }
        : session) }
    });
  });

  await page.goto(chatUrl);
  const draft = page.getByPlaceholder(/Message the manager/);
  const terminal = page.getByRole('heading', { name: 'Terminal', exact: true });
  const rail = page.getByRole('complementary', { name: 'Chat navigation' });
  await expect(draft).toBeVisible();
  const expectChatInFirstRow = async () => {
    const bounds = (await draft.boundingBox())!;
    const navigation = (await rail.boundingBox())!;
    const panel = (await terminal.boundingBox())!;
    expect(bounds.x).toBeGreaterThan(navigation.x + navigation.width);
    expect(bounds.x + bounds.width).toBeLessThan(panel.x);
    expect(bounds.width).toBeGreaterThan(240);
    expect(bounds.y + bounds.height).toBeLessThan(900);
  };

  await openTool(page, 'Terminal');
  await expect(terminal).toBeVisible();
  await expect.poll(() => opens.length).toBeGreaterThan(0);
  await expectChatInFirstRow();
  await openTool(page, /^Preview/);
  await expect(page.getByRole('heading', { name: 'Preview', exact: true })).toBeVisible();
  await expectChatInFirstRow();

  const originalSocket = opens[0].socket;
  await originalSocket.close();
  await expect.poll(() => opens.some((open) => open.socket !== originalSocket), { timeout: 12_000 }).toBe(true);
  await expect(terminal).toBeVisible();
  await expectChatInFirstRow();

  archived = true;
  await expect(page.getByText('archived · read only')).toBeVisible({ timeout: 10_000 });
  await expect(terminal).toHaveCount(0);
});
