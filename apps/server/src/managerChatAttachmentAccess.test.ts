/**
 * The WebSocket attachment access policy (send + history), exercised with
 * the real authorized server stack: a credentialless trusted-LAN socket, a
 * paired device, and the owner. Attachment ids are bound to the uploading
 * principal (chatAttachments' uploadedBy) -- the deny cases stop before
 * any session work, the allowed cases proceed into the send boundary (its
 * resolution error or a completed turn proves the gate passed).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createAuthorizedWebSocketServer } from './webSocketAuth.js';
import { createWebSocketHandler } from './wsServer.js';
import { DeviceAccess, DEVICE_COOKIE } from './deviceAccess.js';
import { setChatSessionStoreOptions } from './managerChat/chatSessions.js';
import { setSessionLogOptions } from './managerChat/ManagerChatManager.js';
import { resolveAdapter } from './managerChat/registry.js';
import { storeChatAttachment } from './managerChat/chatAttachments.js';
import { appendEvents } from './managerChat/sessionLog.js';
import type { ServerMessage } from '@git-agent-harness/contracts';

/** Resolves the next message carrying this requestId, skipping the
 * connection's welcome and unrelated pushes. */
function replyFor(ws: WebSocket, requestId: string): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${requestId}`)), 15_000);
    const handle = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as ServerMessage & { requestId?: string };
      if (message.requestId !== requestId) return;
      clearTimeout(timer);
      ws.off('message', handle);
      resolve(message);
    };
    ws.on('message', handle);
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function openSocket(port: number, headers: Record<string, string>): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  // Drain the welcome push so it cannot be mistaken for a reply.
  await new Promise<void>((resolve) => {
    ws.once('message', (data) => {
      if ((JSON.parse(data.toString()) as ServerMessage).type === 'server.welcome') resolve();
    });
  });
  return ws;
}

test('attachment use is bound to the WS principal; credentialless and foreign-device reuse is denied', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-access-'));
  const savedEnv = { ...process.env };
  process.env.PARASAUR_WS_AUTH_MODE = 'trusted_lan';
  process.env.PARASAUR_ALLOW_INSECURE_HTTP = '1';
  process.env.COORDINATOR_TOKEN = 'owner-token';
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(dir, 'manager-chat.json');
  process.env.PARASAUR_GATEWAY_SETTINGS_PATH = join(dir, 'gateway.json');
  process.env.TDAI_GATEWAY_URL = 'http://127.0.0.1:1';
  setSessionLogOptions({ stateDir: join(dir, 'chat') });
  setChatSessionStoreOptions({ stateDir: join(dir, 'chat') });

  const access = new DeviceAccess(join(dir, 'devices.json'));
  const deviceA = access.pairApprovedDevice('phone-a');
  const deviceB = access.pairApprovedDevice('phone-b');
  const profile = `attachment-access-${Date.now()}`;

  const server = http.createServer();
  const wss = createAuthorizedWebSocketServer(server, 'central', access);
  createWebSocketHandler(wss);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  // A history with an attachment-chip turn, for the history strip check.
  appendEvents(profile, [
    { type: 'turn/start', seq: 1, turn: 1, timestamp: 1 },
    {
      type: 'user/message', seq: 2, turn: 1, text: 'see this', source: 'prompt', timestamp: 2,
      attachments: [{ id: 'aaaa0000aaaa0000', name: 'shot.png', mimeType: 'image/png', size: 3, kind: 'image' }]
    },
    { type: 'turn/end', seq: 3, turn: 1, reason: { kind: 'complete' }, timestamp: 3 }
  ], { stateDir: join(dir, 'chat'), sessionId: 'default' });

  const owned = await storeChatAttachment(profile, 'default', { name: 'a.txt', mimeType: null, bytes: new Uint8Array([1]) }, { stateDir: join(dir, 'chat') });
  const foreign = await storeChatAttachment(profile, 'default', { name: 'b.txt', mimeType: null, bytes: new Uint8Array([1]), uploadedBy: deviceA.device.id }, { stateDir: join(dir, 'chat') });

  const hermes = resolveAdapter('hermes');
  const originalRunTurn = hermes.runTurn;
  hermes.runTurn = async () => ({ reply: 'ok', model: null, usage: null });

  const sockets: WebSocket[] = [];
  const send = async (ws: WebSocket, requestId: string, attachments: string[]): Promise<ServerMessage> => {
    const reply = replyFor(ws, requestId);
    ws.send(JSON.stringify({ type: 'manager.chat.send', requestId, profile, message: 'hello', attachments }));
    return reply;
  };
  try {
    // Credentialless trusted-LAN socket: uploads are not usable at all, and
    // history hides other clients' attachment descriptors.
    const lan = await openSocket(port, { host: `192.168.1.25:${port}`, origin: `http://192.168.1.25:${port}` });
    sockets.push(lan);
    const denied = await send(lan, 'req-lan', [owned.id]);
    assert.equal(denied.type, 'error');
    assert.match((denied as { error: string }).error, /Attachments require a paired or owner session/);
    const history = replyFor(lan, 'hist-lan');
    lan.send(JSON.stringify({ type: 'manager.chat.historyRequest', requestId: 'hist-lan', profile }));
    const lanHistory = await history as { turns: { attachments?: unknown }[] };
    assert.equal(lanHistory.turns.some((turn) => turn.attachments !== undefined), false);

    // A paired device cannot reference another principal's upload...
    const deviceSocket = await openSocket(port, { origin: `http://127.0.0.1:${port}`, cookie: `${DEVICE_COOKIE}=${deviceB.token}` });
    sockets.push(deviceSocket);
    const foreignDenied = await send(deviceSocket, 'req-foreign', [foreign.id]);
    assert.equal(foreignDenied.type, 'error');
    assert.match((foreignDenied as { error: string }).error, /another session principal/);

    // ...but an id that is not another principal's passes the gate: the
    // reply is the send boundary's resolution error, not an access denial.
    const ownAllowed = await send(deviceSocket, 'req-own', ['0000000000000000']);
    assert.equal(ownAllowed.type, 'error');
    assert.match((ownAllowed as { error: string }).error, /no longer available/);

    // The owner may use any upload: the foreign id passes the gate,
    // resolves, and completes the turn.
    const owner = await openSocket(port, { authorization: 'Bearer owner-token' });
    sockets.push(owner);
    const ownerReply = await send(owner, 'req-owner', [foreign.id]);
    assert.equal(ownerReply.type, 'manager.chat.reply');

    // The owner's history DOES show the attachment chips.
    const ownerHistory = replyFor(owner, 'hist-owner');
    owner.send(JSON.stringify({ type: 'manager.chat.historyRequest', requestId: 'hist-owner', profile }));
    const ownerHistoryReply = await ownerHistory as { turns: { attachments?: unknown }[] };
    assert.ok(ownerHistoryReply.turns.some((turn) => turn.attachments !== undefined));
  } finally {
    hermes.runTurn = originalRunTurn;
    for (const ws of sockets) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = savedEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
