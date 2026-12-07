import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHAT_ATTACHMENT_LIMITS,
  chatAttachmentsDir,
  listChatAttachments,
  pendingChatAttachments,
  removeChatAttachments,
  resolveChatAttachments,
  sanitizeAttachmentName,
  storeChatAttachment,
  validateAttachmentBatch
} from './chatAttachments.js';
import { appendEvents } from './sessionLog.js';
import type { ChatSessionEvent } from '@git-agent-harness/contracts';

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'gah-chat-attachments-'));
}

function pngBytes(size = 16): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47]);
  return bytes;
}

test('store + resolve round trip: descriptor, kind, and a path inside the session store', () => {
  const dir = tempStateDir();
  try {
    const image = storeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: 'image/png', bytes: pngBytes() }, { stateDir: dir });
    const file = storeChatAttachment('gah', 'sess-1', { name: 'notes.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('hello') }, { stateDir: dir });
    assert.equal(image.kind, 'image');
    assert.equal(file.kind, 'file');
    assert.equal(image.size, 16);
    assert.equal(image.mimeType, 'image/png');

    const resolved = resolveChatAttachments('gah', 'sess-1', [image.id, file.id], { stateDir: dir });
    assert.equal(resolved.length, 2);
    const storageDir = chatAttachmentsDir('gah', 'sess-1', { stateDir: dir });
    for (const attachment of resolved) {
      assert.ok(attachment.path.startsWith(storageDir), 'stored path stays inside the session attachments dir');
      assert.ok(existsSync(attachment.path));
    }
    assert.equal(resolved[0].id, image.id);
    assert.equal(resolved[1].name, 'notes.txt');
    assert.equal(readFileSync(resolved[1].path, 'utf8'), 'hello');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeAttachmentName rejects path traversal, control characters, and empty names', () => {
  assert.equal(sanitizeAttachmentName('report.pdf'), 'report.pdf');
  for (const bad of ['../etc/passwd', 'a/b', 'a\\b', '', '   ', '.', '..', 'sub\x07dir/x', 'na\x00me']) {
    assert.throws(() => sanitizeAttachmentName(bad), Error, `expected rejection: ${JSON.stringify(bad)}`);
  }
  assert.throws(() => sanitizeAttachmentName(`${'x'.repeat(256)}.txt`));
  // A name with no separator but unicode-safe length passes through as-is.
  assert.equal(sanitizeAttachmentName('ümlaut image.PNG'), 'ümlaut image.PNG');
});

test('a stored file is named by the server id plus the sanitized name, never raw input', () => {
  const dir = tempStateDir();
  try {
    // Basename-only name: any traversal attempt is rejected before storage,
    // and the on-disk entry is prefixed by the server-generated id.
    const attachment = storeChatAttachment('gah', 'sess-1', { name: 'plain.txt', mimeType: null, bytes: new Uint8Array(4) }, { stateDir: dir });
    const entries = readdirSync(chatAttachmentsDir('gah', 'sess-1', { stateDir: dir }));
    assert.ok(entries.includes(`${attachment.id}-plain.txt`));
    assert.ok(entries.includes(`${attachment.id}.json`));
    // 0600 bytes, 0700 directory.
    assert.equal(statSync(attachment.path).mode & 0o777, 0o600);
    assert.equal(statSync(chatAttachmentsDir('gah', 'sess-1', { stateDir: dir })).mode & 0o777, 0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('per-file limit is enforced at store time', () => {
  const dir = tempStateDir();
  try {
    assert.throws(() => storeChatAttachment('gah', 'sess-1', {
      name: 'big.bin', mimeType: null, bytes: new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 1)
    }, { stateDir: dir }), /larger than/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateAttachmentBatch enforces count and total size per message', () => {
  const one = { name: 'a', size: 1 };
  validateAttachmentBatch(Array.from({ length: CHAT_ATTACHMENT_LIMITS.maxPerMessage }, () => one));
  assert.throws(() => validateAttachmentBatch(Array.from({ length: CHAT_ATTACHMENT_LIMITS.maxPerMessage + 1 }, () => one)), /at most/);
  const half = { name: 'b', size: Math.ceil(CHAT_ATTACHMENT_LIMITS.maxMessageBytes / 2) };
  validateAttachmentBatch([half, half]);
  assert.throws(() => validateAttachmentBatch([half, half, half]), /per-message limit/);
});

test('resolveChatAttachments names the missing id instead of silently dropping it', () => {
  const dir = tempStateDir();
  try {
    const stored = storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    assert.throws(() => resolveChatAttachments('gah', 'sess-1', [stored.id, 'gone-id'], { stateDir: dir }), /gone-id.*no longer available/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pendingChatAttachments excludes ids already referenced by a logged prompt', () => {
  const dir = tempStateDir();
  try {
    const first = storeChatAttachment('gah', 'sess-1', { name: 'first.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    const second = storeChatAttachment('gah', 'sess-1', { name: 'second.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    assert.equal(pendingChatAttachments('gah', 'sess-1', { stateDir: dir }).length, 2);
    const sent: ChatSessionEvent = {
      type: 'user/message', seq: 2, turn: 1, text: 'go', source: 'prompt', timestamp: 1,
      attachments: [{ id: first.id, name: first.name, mimeType: null, size: first.size, kind: 'file' }]
    };
    appendEvents('gah', [{ type: 'turn/start', seq: 1, turn: 1, timestamp: 1 }, sent], { stateDir: dir, sessionId: 'sess-1' });
    const pending = pendingChatAttachments('gah', 'sess-1', { stateDir: dir });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, second.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('removeChatAttachments reclaims the session store; the log keeps the descriptors', () => {
  const dir = tempStateDir();
  try {
    const stored = storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    const sent: ChatSessionEvent = {
      type: 'user/message', seq: 2, turn: 1, text: 'go', source: 'prompt', timestamp: 1,
      attachments: [{ id: stored.id, name: stored.name, mimeType: null, size: stored.size, kind: 'file' }]
    };
    appendEvents('gah', [{ type: 'turn/start', seq: 1, turn: 1, timestamp: 1 }, sent], { stateDir: dir, sessionId: 'sess-1' });
    removeChatAttachments('gah', 'sess-1', { stateDir: dir });
    assert.equal(listChatAttachments('gah', 'sess-1', { stateDir: dir }).length, 0);
    assert.ok(!existsSync(chatAttachmentsDir('gah', 'sess-1', { stateDir: dir })));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
