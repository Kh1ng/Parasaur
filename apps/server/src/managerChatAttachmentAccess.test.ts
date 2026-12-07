/**
 * The WebSocket attachment access policy (send + history), exercised with
 * the real authorized server stack: a credentialless trusted-LAN socket,
 * paired devices, a GitLab identity, and the owner. Attachment ids are
 * bound to the uploading principal (chatAttachments' mayUseAttachment).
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
import { setBackendForProfile } from './managerChat/settingsStore.js';
import { GitLabIdentity, GITLAB_IDENTITY_HEADER } from './integrations/gitlab/identity.js';
import { removeChatAttachments, storeChatAttachment } from './managerChat/chatAttachments.js';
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

  setBackendForProfile(profile, 'claude');
  // A GitLab identity provider that maps one assertion to phone-b's
  // paired controller: the identity is that principal, never the owner.
  const gitLab = new GitLabIdentity({ authenticate: ({ assertion }) => assertion === 'gl-b'
    ? { id: deviceB.device.id, displayName: 'GitLab B', role: 'controller', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
    : null }, access);
  const server = http.createServer();
  const wss = createAuthorizedWebSocketServer(server, 'central', access, Date.now, gitLab);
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

  const owned = await storeChatAttachment(profile, 'default', { name: 'a.txt', mimeType: null, bytes: new TextEncoder().encode('a') }, { stateDir: join(dir, 'chat') });
  const foreign = await storeChatAttachment(profile, 'default', { name: 'b.txt', mimeType: null, bytes: new TextEncoder().encode('b'), principal: { kind: 'device', id: deviceA.device.id } }, { stateDir: join(dir, 'chat') });
  const gitLabOwn = await storeChatAttachment(profile, 'default', { name: 'g.txt', mimeType: null, bytes: new TextEncoder().encode('g'), principal: { kind: 'device', id: deviceB.device.id } }, { stateDir: join(dir, 'chat') });

  const claude = resolveAdapter('claude');
  const originalRunTurn = claude.runTurn;
  claude.runTurn = async () => ({ reply: 'ok', model: null, usage: null });

  const sockets: WebSocket[] = [];
  const send = async (ws: WebSocket, requestId: string, attachments: string[]): Promise<ServerMessage> => {
    const reply = replyFor(ws, requestId);
    ws.send(JSON.stringify({ type: 'manager.chat.send', requestId, profile, message: 'hello', quotedContext: 'quoted diff line', attachments }));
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
    assert.ok(!JSON.stringify(denied).includes(dir), 'no node-local path in an error');
    const history = replyFor(lan, 'hist-lan');
    lan.send(JSON.stringify({ type: 'manager.chat.historyRequest', requestId: 'hist-lan', profile }));
    const lanHistory = await history as { turns: { attachments?: unknown }[] };
    assert.equal(lanHistory.turns.some((turn) => turn.attachments !== undefined), false);

    // A paired device cannot reference another principal's upload...
    const deviceSocket = await openSocket(port, { origin: `http://127.0.0.1:${port}`, cookie: `${DEVICE_COOKIE}=${deviceB.token}` });
    sockets.push(deviceSocket);
    const foreignDenied = await send(deviceSocket, 'req-foreign', [foreign.id]);
    assert.equal(foreignDenied.type, 'error');
    assert.match((foreignDenied as { error: string }).error, /another principal/);
    const missing = await send(deviceSocket, 'req-missing', ['0000000000000000']);
    assert.match((missing as { error: string }).error, /no longer available/);

    // A GitLab identity is its own (mapped) principal: not the owner, and
    // bound to its own uploads.
    const gitLabSocket = await openSocket(port, { origin: `http://127.0.0.1:${port}`, [GITLAB_IDENTITY_HEADER]: 'gl-b' });
    sockets.push(gitLabSocket);
    const gitLabDenied = await send(gitLabSocket, 'req-gitlab-foreign', [foreign.id]);
    assert.match((gitLabDenied as { error: string }).error, /another principal/);
    assert.equal((await send(gitLabSocket, 'req-gitlab-own', [gitLabOwn.id])).type, 'manager.chat.reply');

    // The owner may use any upload: the foreign id passes the gate,
    // resolves, and completes the turn.
    const owner = await openSocket(port, { authorization: 'Bearer owner-token' });
    sockets.push(owner);
    const ownerReply = await send(owner, 'req-owner', [foreign.id]);
    assert.equal(ownerReply.type, 'manager.chat.reply');

    // The owner's turn keeps both the quoted diff and the attachment descriptor.
    const ownerHistory = replyFor(owner, 'hist-owner');
    owner.send(JSON.stringify({ type: 'manager.chat.historyRequest', requestId: 'hist-owner', profile }));
    const ownerHistoryReply = await ownerHistory as { turns: { text: string; attachments?: { id: string }[] }[] };
    assert.ok(ownerHistoryReply.turns.some((turn) =>
      turn.text.includes('quoted diff line') && turn.attachments?.some((attachment) => attachment.id === foreign.id)
    ));
  } finally {
    claude.runTurn = originalRunTurn;
    for (const ws of sockets) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = savedEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history descriptors follow the principal, and reclaimed bytes are marked unavailable', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-access-2-'));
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
  const profile = `attachment-access-2-${Date.now()}`;

  // One upload by phone-a, one by the owner; a logged turn references both.
  const deviceFile = await storeChatAttachment(profile, 'default', { name: 'device.txt', mimeType: null, bytes: new TextEncoder().encode('d'), principal: { kind: 'device', id: deviceA.device.id } }, { stateDir: join(dir, 'chat') });
  const ownerFile = await storeChatAttachment(profile, 'default', { name: 'owner.txt', mimeType: null, bytes: new TextEncoder().encode('o') }, { stateDir: join(dir, 'chat') });
  const descriptor = (stored: { id: string; name: string; mimeType: string | null; size: number; kind: 'image' | 'file' }) =>
    ({ id: stored.id, name: stored.name, mimeType: stored.mimeType, size: stored.size, kind: stored.kind });
  appendEvents(profile, [
    { type: 'turn/start', seq: 1, turn: 1, timestamp: 1 },
    { type: 'user/message', seq: 2, turn: 1, text: 'both files', source: 'prompt', timestamp: 2, attachments: [descriptor(deviceFile), descriptor(ownerFile)] },
    { type: 'turn/end', seq: 3, turn: 1, reason: { kind: 'complete' }, timestamp: 3 }
  ], { stateDir: join(dir, 'chat'), sessionId: 'default' });

  const server = http.createServer();
  const wss = createAuthorizedWebSocketServer(server, 'central', access);
  createWebSocketHandler(wss);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const sockets: WebSocket[] = [];
  const historyFor = async (ws: WebSocket, requestId: string): Promise<{ turns: { attachments?: { id: string; unavailable?: boolean }[] }[] }> => {
    const reply = replyFor(ws, requestId);
    ws.send(JSON.stringify({ type: 'manager.chat.historyRequest', requestId, profile }));
    return reply as Promise<{ turns: { attachments?: { id: string; unavailable?: boolean }[] }[] }>;
  };
  try {
    // The uploading device sees its own descriptor; the owner's stays hidden.
    const deviceASocket = await openSocket(port, { origin: `http://127.0.0.1:${port}`, cookie: `${DEVICE_COOKIE}=${deviceA.token}` });
    sockets.push(deviceASocket);
    const aHistory = await historyFor(deviceASocket, 'hist-a');
    const aIds = aHistory.turns.flatMap((turn) => turn.attachments ?? []).map((attachment) => attachment.id);
    assert.deepEqual(aIds, [deviceFile.id]);

    // A different paired device sees neither descriptor.
    const deviceBSocket = await openSocket(port, { origin: `http://127.0.0.1:${port}`, cookie: `${DEVICE_COOKIE}=${deviceB.token}` });
    sockets.push(deviceBSocket);
    const bHistory = await historyFor(deviceBSocket, 'hist-b');
    assert.equal(bHistory.turns.some((turn) => turn.attachments !== undefined), false);

    // The owner sees both -- and once the bytes are reclaimed, both carry
    // the unavailable marker instead of rendering as usable files.
    const owner = await openSocket(port, { authorization: 'Bearer owner-token' });
    sockets.push(owner);
    const ownerHistory = await historyFor(owner, 'hist-owner-1');
    assert.deepEqual(ownerHistory.turns.flatMap((turn) => turn.attachments ?? []).map((attachment) => attachment.id).sort(), [deviceFile.id, ownerFile.id].sort());
    removeChatAttachments(profile, 'default', { stateDir: join(dir, 'chat') });
    const reclaimedHistory = await historyFor(owner, 'hist-owner-2');
    const reclaimed = reclaimedHistory.turns.flatMap((turn) => turn.attachments ?? []);
    assert.equal(reclaimed.length, 2);
    assert.ok(reclaimed.every((attachment) => attachment.unavailable === true), 'reclaimed attachments render as unavailable');
  } finally {
    for (const ws of sockets) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = savedEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
