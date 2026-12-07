import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createChatAttachmentRouter } from './chatAttachmentRoutes.js';
import { archiveSession, createSession, setChatSessionStoreOptions, storeSession } from './chatSessions.js';
import { CHAT_ATTACHMENT_LIMITS, chatAttachmentsDir } from './chatAttachments.js';

async function withServer(handler: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  // The real server mounts the router at this path prefix (behind /api auth).
  app.use('/api/manager-chat/attachments', createChatAttachmentRouter({ defaultProfile: () => 'gah' }));
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    await handler(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manager-chat/attachments`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function post(base: string, query: string, body: Uint8Array | string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...headers },
    body
  });
}

test('attachment upload stores one file for a live local session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    const session = await createSession({ profile: 'gah', profileInfo: { repo_id: 'r', local_path: dir, worktree_base: '' }, backend: 'claude' }, { stateDir: dir });
    await withServer(async (base) => {
      const response = await post(base, `?profile=gah&sessionId=${session.id}&name=shot.png&mime=image/png`, new Uint8Array([1, 2, 3]));
      assert.equal(response.status, 201);
      const attachment = await response.json() as { id: string; name: string; kind: string; size: number; mimeType: string };
      assert.equal(attachment.name, 'shot.png');
      assert.equal(attachment.kind, 'image');
      assert.equal(attachment.size, 3);
      assert.equal(attachment.mimeType, 'image/png');
      assert.ok(attachment.id.length > 0);
      // Second upload joins the same pending batch.
      const second = await post(base, `?profile=gah&sessionId=${session.id}&name=notes.txt`, new Uint8Array([4]));
      assert.equal(second.status, 201);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the default conversation accepts uploads without a session record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    await withServer(async (base) => {
      const response = await post(base, '?profile=gah&sessionId=default&name=a.txt', new Uint8Array([1]));
      assert.equal(response.status, 201);
      assert.ok(chatAttachmentsDir('gah', 'default', { stateDir: dir }).length > 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uploads fail clearly for unknown, archived, and remote-workspace sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    const localPath = mkdtempSync(join(tmpdir(), 'gah-attachment-checkout-'));
    try {
      const archived = await createSession({ profile: 'gah', profileInfo: { repo_id: 'r', local_path: localPath, worktree_base: '' }, backend: 'claude' }, { stateDir: dir });
      await archiveSession('gah', archived.id, { local_path: localPath }, { stateDir: dir });
      const remote = await createSession({ profile: 'gah', profileInfo: { repo_id: 'r', local_path: localPath, worktree_base: '' }, backend: 'claude' }, { stateDir: dir });
      storeSession({ ...remote, remoteWorkspace: true }, { stateDir: dir });
      await withServer(async (base) => {
        const unknown = await post(base, '?profile=gah&sessionId=missing&name=a.txt', new Uint8Array([1]));
        assert.equal(unknown.status, 404);
        assert.match(((await unknown.json()) as { message: string }).message, /No chat session/);
        const archivedResponse = await post(base, `?profile=gah&sessionId=${archived.id}&name=a.txt`, new Uint8Array([1]));
        assert.equal(archivedResponse.status, 409);
        assert.match(((await archivedResponse.json()) as { message: string }).message, /archived/);
        const remoteResponse = await post(base, `?profile=gah&sessionId=${remote.id}&name=a.txt`, new Uint8Array([1]));
        assert.equal(remoteResponse.status, 400);
        assert.match(((await remoteResponse.json()) as { message: string }).message, /another node/);
      });
    } finally {
      rmSync(localPath, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('path traversal in the file name is rejected with a 400', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    await withServer(async (base) => {
      for (const name of ['../escape.txt', 'a/b.txt', 'a\\b.txt']) {
        const response = await post(base, `?profile=gah&sessionId=default&name=${encodeURIComponent(name)}`, new Uint8Array([1]));
        assert.equal(response.status, 400, name);
        assert.match(((await response.json()) as { message: string }).message, /plain file name|backslash/);
      }
      const missing = await post(base, '?profile=gah&sessionId=default', new Uint8Array([1]));
      assert.equal(missing.status, 400);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a body over the per-file limit is refused, not truncated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    await withServer(async (base) => {
      const response = await post(base, '?profile=gah&sessionId=default&name=big.bin', new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 2));
      assert.equal(response.status, 413);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the pending-message count limit is enforced across uploads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    await withServer(async (base) => {
      for (let index = 0; index < CHAT_ATTACHMENT_LIMITS.maxPerMessage; index += 1) {
        const response = await post(base, `?profile=gah&sessionId=default&name=f${index}.txt`, new Uint8Array([1]));
        assert.equal(response.status, 201);
      }
      const over = await post(base, '?profile=gah&sessionId=default&name=one-too-many.txt', new Uint8Array([1]));
      assert.equal(over.status, 400);
      assert.match(((await over.json()) as { message: string }).message, /at most 20 attachments/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-octet-stream body is rejected as unsupported media', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-attachment-routes-'));
  setChatSessionStoreOptions({ stateDir: dir });
  try {
    await withServer(async (base) => {
      const response = await post(base, '?profile=gah&sessionId=default&name=a.txt', JSON.stringify({ not: 'bytes' }), { 'Content-Type': 'application/json' });
      assert.equal(response.status, 415);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
