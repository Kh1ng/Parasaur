/**
 * The chat attachment upload/delete routes behind the real /api auth
 * middleware and a DeviceAccess store: the access matrix (owner, paired
 * devices, bogus credentials) is exercised with the same middleware the
 * server mounts, not a bare router.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { authMiddleware } from '../authMiddleware.js';
import { DeviceAccess, DEVICE_COOKIE } from '../deviceAccess.js';
import { attachmentPrincipal, createChatAttachmentRouter } from './chatAttachmentRoutes.js';
import { CHAT_ATTACHMENT_LIMITS, listChatAttachments, resolveChatAttachments } from './chatAttachments.js';
import { createSession, setChatSessionStoreOptions } from './chatSessions.js';
import { appendEvents } from './sessionLog.js';

function pngBytes(size = 32): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
}

interface TestServer {
  base: string;
  stateDir: string;
  deviceA: string;
  deviceB: string;
  close: () => Promise<void>;
}

async function withServer(handler: (server: TestServer) => Promise<void>, options: { limiter?: express.RequestHandler } = {}): Promise<void> {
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
    ...(options.limiter ? { limiter: options.limiter } : {})
  });
  // Same composition as server.ts: global auth, then the router (which
  // mounts its own rate limiter unless the test injects one), at the same path.
  app.use('/api/manager-chat/attachments', authMiddleware, router);
  await createSession({ profile: 'gah', profileInfo: { repo_id: 'r', local_path: dir, worktree_base: '' }, backend: 'claude' }, { stateDir: dir }).catch(() => undefined);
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
    const second = await post(base, '?profile=gah&sessionId=default&name=notes.txt', new Uint8Array([4]));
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
    const resolved = resolveChatAttachments('gah', 'default', [attachment.id], { stateDir });
    assert.equal(readFileSync(resolved[0].path, 'utf8'), forged);
    assert.throws(() => resolveChatAttachments('gah', 'default', ['deadbeefdeadbeef'], { stateDir }), /no longer available/);
  });
});

test('the mount refuses unauthenticated principals (real middleware)', async () => {
  await withServer(async ({ base }) => {
    const response = await post(base, '?profile=gah&sessionId=default&name=a.txt', new Uint8Array([1]), {
      Cookie: `${DEVICE_COOKIE}=00000000-0000-4000-8000-000000000000.bogusbogusbogusbogusbogusbogus12`
    });
    assert.equal(response.status, 401);
  });
});

test('uploads are refused for unknown profiles and sessions; worker nodes refuse uploads outright', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await post(base, '?profile=nope&sessionId=default&name=a.txt', new Uint8Array([1]))).status, 404);
    assert.equal((await post(base, '?profile=gah&sessionId=missing&name=a.txt', new Uint8Array([1]))).status, 404);
  });
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-worker-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    const app = express();
    app.use(createChatAttachmentRouter({ defaultProfile: () => 'gah', nodeRole: 'worker', profileExists: async () => true }));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/?profile=gah&sessionId=default&name=a.txt`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([1])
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
      const response = await post(base, `?profile=gah&sessionId=default&name=${encodeURIComponent(name)}`, new Uint8Array([1]));
      assert.equal(response.status, 400, name);
      assert.match((await response.json() as { message: string }).message, /plain file name|backslash|control/);
    }
    const missing = await post(base, '?profile=gah&sessionId=default', new Uint8Array([1]));
    assert.equal(missing.status, 400);
    const json = await post(base, '?profile=gah&sessionId=default&name=a.txt', JSON.stringify({ x: 1 }), { 'Content-Type': 'application/json' });
    assert.equal(json.status, 415);
  });
});

test('a body over the per-file limit is refused while streaming; images over their lower cap after', async () => {
  await withServer(async ({ base }) => {
    const response = await post(base, '?profile=gah&sessionId=default&name=big.bin', new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 2));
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
      const response = await post(base, `?profile=gah&sessionId=default&name=${name}`, new Uint8Array([1]),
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

test('the router mounts its own rate limiter', async () => {
  await withServer(async ({ base }) => {
    const send = () => post(base, '?profile=gah&sessionId=default&name=a.txt', new Uint8Array([1]));
    assert.equal((await send()).status, 201);
    assert.equal((await send()).status, 201);
    assert.equal((await send()).status, 429);
  }, {
    limiter: rateLimit({ windowMs: 60_000, limit: 2, validate: false, message: { error: 'rate_limited', message: 'Too many attachment uploads. Retry in a minute.' } })
  });
});

test('attachmentPrincipal normalizes the middleware principal to an uploader id', () => {
  assert.equal(attachmentPrincipal({ kind: 'owner' }), null);
  assert.equal(attachmentPrincipal({ kind: 'device', id: 'abc' }), 'abc');
  assert.equal(attachmentPrincipal(undefined), undefined);
  assert.equal(attachmentPrincipal({ kind: 'other' }), undefined);
  assert.equal(attachmentPrincipal({ kind: 'device' }), undefined);
});

test('the session quota refuses further uploads once the durable budget is spent', async () => {
  await withServer(async ({ base }) => {
    // Fill the session quota with files just under the file cap; the
    // quota check runs before the body is read.
    const big = new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes - 1024);
    const uploadsNeeded = Math.ceil(CHAT_ATTACHMENT_LIMITS.maxSessionBytes / big.byteLength) + 1;
    for (let index = 0; index < uploadsNeeded; index += 1) {
      const response = await post(base, `?profile=gah&sessionId=default&name=fill${index}.bin`, big);
      if (response.status === 413) {
        assert.match((await response.json() as { message: string }).message, /attachment storage is full/);
        return;
      }
      assert.equal(response.status, 201);
    }
    assert.fail('session quota was never reached');
  });
});
