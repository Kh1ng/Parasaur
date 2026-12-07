/**
 * The chat attachment upload/delete routes behind the real /api auth
 * middleware and a DeviceAccess store: the access matrix (owner, paired
 * devices, bogus credentials) is exercised with the same middleware the
 * server mounts, not a bare router.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { authMiddleware } from '../authMiddleware.js';
import { DeviceAccess, DEVICE_COOKIE } from '../deviceAccess.js';
import { attachmentPrincipal, chatAttachmentRateLimit, createChatAttachmentRouter } from './chatAttachmentRoutes.js';
import { CHAT_ATTACHMENT_LIMITS, listChatAttachments, loadChatAttachments } from './chatAttachments.js';
import { createSession, setChatSessionStoreOptions } from './chatSessions.js';
import { appendEvents } from './sessionLog.js';

const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
function pngBytes(): Uint8Array {
  return TINY_PNG;
}

interface TestServer {
  base: string;
  stateDir: string;
  deviceA: string;
  deviceB: string;
  close: () => Promise<void>;
}

async function withLimits(overrides: Partial<typeof CHAT_ATTACHMENT_LIMITS>, run: () => Promise<void>): Promise<void> {
  const saved = { ...CHAT_ATTACHMENT_LIMITS };
  Object.assign(CHAT_ATTACHMENT_LIMITS, overrides);
  try {
    await run();
  } finally {
    Object.assign(CHAT_ATTACHMENT_LIMITS, saved);
  }
}

async function withServer(handler: (server: TestServer) => Promise<void>, options: { rateLimit?: number; defaultBackend?: string } = {}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  const access = new DeviceAccess(join(dir, 'devices.json'));
  const deviceA = access.pairApprovedDevice('phone-a').token;
  const deviceB = access.pairApprovedDevice('phone-b').token;
  const app = express();
  app.locals.deviceAccess = access;
  const router = createChatAttachmentRouter({
    defaultProfile: () => 'gah',
    nodeRole: 'central',
    profileExists: async (profile: string) => profile === 'gah',
    defaultBackend: () => options.defaultBackend ?? 'claude'
  });
  // Same composition as server.ts: the attachment rate limiter, the global
  // /api auth middleware, then the router, at the same paths.
  app.use('/api/manager-chat/attachments', chatAttachmentRateLimit(options.rateLimit));
  app.use('/api', authMiddleware);
  app.use('/api/manager-chat/attachments', router);
  await createSession({ profile: 'gah', profileInfo: { repo_id: 'r', local_path: dir, worktree_base: '' }, backend: 'agy', sessionId: 'agy-chat', worktree: false }, { stateDir: dir });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    await handler({
      base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manager-chat/attachments`,
      stateDir: dir,
      deviceA,
      deviceB,
      close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

async function post(base: string, query: string, body: Uint8Array | string, headers: Record<string, string> = {}): Promise<Response> {
  // Ambient cookie credentials require a same-origin request, so every
  // request carries the Origin the browser would send.
  return fetch(`${base}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', Origin: new URL(base).origin, ...headers },
    body
  });
}

async function del(base: string, path: string, query: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}${path}${query}`, { method: 'DELETE', headers: { Origin: new URL(base).origin, ...headers } });
}

test('upload stores a file for a live local session and returns only the public descriptor', async () => {
  await withServer(async ({ base }) => {
    const response = await post(base, '?profile=gah&sessionId=default&name=shot.png&mime=image/png', pngBytes());
    assert.equal(response.status, 201);
    const attachment = await response.json() as Record<string, unknown>;
    // Response shape: exactly the five public fields; the node-local
    // storage path never reaches the client.
    assert.deepEqual(Object.keys(attachment).sort(), ['id', 'kind', 'mimeType', 'name', 'size']);
    assert.equal(attachment.kind, 'image');
    assert.equal(attachment.mimeType, 'image/png');
    // Second upload joins the same session store.
    const second = await post(base, '?profile=gah&sessionId=default&name=notes.txt', 'notes');
    assert.equal(second.status, 201);
  });
});

test('an upload named *.json is payload, not metadata: a forged manifest cannot be planted', async () => {
  await withServer(async ({ base, stateDir }) => {
    const forged = JSON.stringify({ id: 'deadbeefdeadbeef', name: 'zz', path: '/etc/passwd', kind: 'image', size: 0, uploadedBy: null });
    const response = await post(base, '?profile=gah&sessionId=default&name=x.json', forged);
    assert.equal(response.status, 201);
    const attachment = await response.json() as { id: string; kind: string };
    assert.equal(attachment.kind, 'file');
    // The upload is its own bytes in the blobs namespace -- not a
    // manifest, and nothing outside the session is readable through it.
    const [loaded] = loadChatAttachments('gah', 'default', [attachment.id], { kind: 'owner' }, { stateDir });
    assert.equal(loaded.data.toString('utf8'), forged);
    assert.throws(() => loadChatAttachments('gah', 'default', ['deadbeefdeadbeef'], { kind: 'owner' }, { stateDir }), /no longer available/);
  });
});

test('the mount refuses unauthenticated principals (real middleware)', async () => {
  await withServer(async ({ base }) => {
    const response = await post(base, '?profile=gah&sessionId=default&name=a.txt', 'x', {
      Cookie: `${DEVICE_COOKIE}=00000000-0000-4000-8000-000000000000.bogusbogusbogusbogusbogusbogus12`
    });
    assert.equal(response.status, 401);
  });
});

test('uploads are refused for unknown profiles and sessions; worker nodes refuse uploads outright', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await post(base, '?profile=nope&sessionId=default&name=a.txt', 'x')).status, 404);
    assert.equal((await post(base, '?profile=gah&sessionId=missing&name=a.txt', 'x')).status, 404);
  });
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-worker-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    const app = express();
    app.use(createChatAttachmentRouter({ defaultProfile: () => 'gah', nodeRole: 'worker', profileExists: async () => true, defaultBackend: () => 'claude' }));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/?profile=gah&sessionId=default&name=a.txt`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'x'
      });
      assert.equal(response.status, 409);
      assert.match((await response.json() as { message: string }).message, /central node/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('path traversal names and non-octet-stream bodies are rejected before storage', async () => {
  await withServer(async ({ base }) => {
    for (const name of ['../escape.txt', 'a/b.txt', 'a\\b.txt']) {
      const response = await post(base, `?profile=gah&sessionId=default&name=${encodeURIComponent(name)}`, 'x');
      assert.equal(response.status, 400, name);
      assert.match((await response.json() as { message: string }).message, /plain file name|backslash|control/);
    }
    const missing = await post(base, '?profile=gah&sessionId=default', 'x');
    assert.equal(missing.status, 400);
    const json = await post(base, '?profile=gah&sessionId=default&name=a.txt', JSON.stringify({ x: 1 }), { 'Content-Type': 'application/json' });
    assert.equal(json.status, 415);
  });
});

test('a body over the per-file limit is refused while streaming; images over their lower cap after', async () => {
  await withServer(async ({ base }) => {
    const response = await post(base, '?profile=gah&sessionId=default&name=big.txt', new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 2).fill(0x61));
    assert.equal(response.status, 413);
    const oversizedImage = new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxImageBytes + 1);
    oversizedImage.set(pngBytes());
    const imageResponse = await post(base, '?profile=gah&sessionId=default&name=big.png&mime=image/png', oversizedImage);
    assert.equal(imageResponse.status, 413);
    assert.match((await imageResponse.json() as { message: string }).message, /Images are limited/);
  });
});

test('DELETE discards an unsent upload; the access matrix binds it to the uploading principal', async () => {
  await withServer(async ({ base, stateDir, deviceA, deviceB }) => {
    const upload = async (cookie: string | undefined, name: string): Promise<string> => {
      const response = await post(base, `?profile=gah&sessionId=default&name=${name}`, 'x',
        cookie ? { Cookie: `${DEVICE_COOKIE}=${cookie}` } : undefined);
      assert.equal(response.status, 201);
      return ((await response.json()) as { id: string }).id;
    };
    const owned = await upload(deviceA, 'a.txt');
    // Device B cannot discard device A's upload; the owner can.
    assert.equal((await del(base, `/${owned}`, '?profile=gah&sessionId=default', { Cookie: `${DEVICE_COOKIE}=${deviceB}` })).status, 403);
    assert.equal((await del(base, `/${owned}`, '?profile=gah&sessionId=default')).status, 200);
    assert.equal(listChatAttachments('gah', 'default', { stateDir }).length, 0);

    // A sent attachment cannot be discarded by its uploader either.
    const sent = await upload(deviceA, 'sent.txt');
    appendEvents('gah', [{
      type: 'user/message', seq: 2, turn: 1, text: 'go', source: 'prompt', timestamp: 1,
      attachments: [{ id: sent, name: 'sent.txt', mimeType: null, size: 1, kind: 'file' }]
    }], { stateDir, sessionId: 'default' });
    const response = await del(base, `/${sent}`, '?profile=gah&sessionId=default', { Cookie: `${DEVICE_COOKIE}=${deviceA}` });
    assert.equal(response.status, 409);
    // A sent attachment is part of the transcript: nobody may discard it.
    assert.equal((await del(base, `/${sent}`, '?profile=gah&sessionId=default')).status, 409);
  });
});

test('every attachment route, DELETE included, is rate-limited ahead of auth', async () => {
  await withServer(async ({ base }) => {
    const send = () => post(base, '?profile=gah&sessionId=default&name=a.txt', 'x');
    assert.equal((await send()).status, 201);
    assert.equal((await del(base, '/0000000000000000', '?profile=gah&sessionId=default')).status, 404);
    assert.equal((await send()).status, 429);
    assert.equal((await del(base, '/0000000000000000', '?profile=gah&sessionId=default')).status, 429);
    // The limiter runs before auth: a bad credential gets 429, not 401.
    assert.equal((await post(base, '?profile=gah&sessionId=default&name=a.txt', 'x', { Cookie: `${DEVICE_COOKIE}=bogus` })).status, 429);
  }, { rateLimit: 2 });
});

test('attachmentPrincipal maps the middleware principal and fails closed on anything else', () => {
  assert.deepEqual(attachmentPrincipal({ kind: 'owner' }), { kind: 'owner' });
  // A GitLab identity authenticates as its mapped paired controller.
  assert.deepEqual(attachmentPrincipal({ kind: 'device', id: 'abc' }), { kind: 'device', id: 'abc' });
  assert.equal(attachmentPrincipal(undefined), null);
  assert.equal(attachmentPrincipal({ kind: 'other' }), null);
  assert.equal(attachmentPrincipal({ kind: 'device' }), null);
});

test('the session quota refuses further uploads once the durable budget is spent', async () => {
  await withLimits({ maxSessionBytes: 4 }, () => withServer(async ({ base, stateDir }) => {
    assert.equal((await post(base, '?profile=gah&sessionId=default&name=a.txt', 'aaaa')).status, 201);
    const response = await post(base, '?profile=gah&sessionId=default&name=b.txt', 'b');
    assert.equal(response.status, 413);
    const body = await response.text();
    assert.match(body, /attachment storage is full/);
    assert.ok(!body.includes(stateDir), 'no node-local path in an error');
  }));
});

test('Vibe and AGY chats refuse uploads with a stable error before reading the body', async () => {
  await withServer(async ({ base, stateDir }) => {
    const response = await post(base, '?profile=gah&sessionId=agy-chat&name=a.txt', 'x');
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'attachments_unsupported', message: 'Attachments are not supported on the agy backend yet. Switch this chat to Claude or Codex, or remove the files.' });
    assert.equal(listChatAttachments('gah', 'agy-chat', { stateDir }).length, 0);
  });
  await withServer(async ({ base }) => {
    const response = await post(base, '?profile=gah&sessionId=default&name=a.txt', 'x');
    assert.equal(response.status, 409);
    assert.match((await response.json() as { message: string }).message, /not supported on the vibe backend/);
  }, { defaultBackend: 'vibe' });
});

/** Starts an upload that sends `head` and then stalls. */
function stalledUpload(base: string, head: string): Promise<number> {
  return new Promise((resolve) => {
    const url = new URL(`${base}?profile=gah&sessionId=default&name=slow.txt`);
    const request = httpRequest(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000', Origin: url.origin } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', () => resolve(-1));
    request.write(head);
  });
}

test('a stalled upload hits the deadline, holds the in-flight budget until then, and leaves nothing behind', async () => {
  await withLimits({ uploadDeadlineMs: 300, maxInFlightBytes: CHAT_ATTACHMENT_LIMITS.maxFileBytes }, () => withServer(async ({ base, stateDir }) => {
    const stalled = stalledUpload(base, 'partial');
    await new Promise((resolve) => setTimeout(resolve, 100));
    // One slot: a concurrent upload is refused while the stalled one holds it.
    assert.equal((await post(base, '?profile=gah&sessionId=default&name=b.txt', 'b')).status, 503);
    assert.notEqual(await stalled, 201, 'the stalled upload is cut off');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await post(base, '?profile=gah&sessionId=default&name=c.txt', 'c')).status, 201, 'the slot is released');
    assert.deepEqual(listChatAttachments('gah', 'default', { stateDir }).map((attachment) => attachment.name), ['c.txt']);
    assert.deepEqual(readdirSync(join(stateDir, 'attachment-uploads')), [], 'no temp file survives');
  }));
});
