import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHAT_ATTACHMENT_LIMITS,
  ChatAttachmentError,
  chatAttachmentsDir,
  deleteChatAttachment,
  expireUnsentChatAttachments,
  finalizeChatAttachment,
  listChatAttachments,
  publicAttachment,
  removeChatAttachments,
  resolveChatAttachments,
  sanitizeAttachmentName,
  sessionAttachmentBytes,
  sniffImageMime,
  storeChatAttachment,
  validateAttachmentBatch
} from './chatAttachments.js';
import { appendEvents } from './sessionLog.js';
import type { ChatSessionEvent } from '@git-agent-harness/contracts';

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'gah-chat-attachments-'));
}

function pngBytes(size = 32): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
}

test('store + resolve round trip: descriptor, kind from magic bytes, path inside the session store', async () => {
  const dir = tempStateDir();
  try {
    const image = await storeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: 'image/svg+xml', bytes: pngBytes() }, { stateDir: dir });
    const file = await storeChatAttachment('gah', 'sess-1', { name: 'notes.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('hello') }, { stateDir: dir });
    // The kind comes from the bytes, never the client's MIME claim.
    assert.equal(image.kind, 'image');
    assert.equal(image.mimeType, 'image/png');
    assert.equal(file.kind, 'file');
    assert.equal(file.size, 5);

    const resolved = resolveChatAttachments('gah', 'sess-1', [image.id, file.id], { stateDir: dir });
    assert.equal(resolved.length, 2);
    const storageDir = chatAttachmentsDir('gah', 'sess-1', { stateDir: dir });
    for (const attachment of resolved) {
      assert.ok(attachment.path.startsWith(join(storageDir, 'blobs')), 'bytes live under the session blobs dir');
      assert.ok(existsSync(attachment.path));
    }
    assert.equal(readFileSync(resolved[1].path, 'utf8'), 'hello');
    // Payloads and metadata are separate namespaces: nothing a client
    // uploads can be mistaken for a manifest.
    assert.deepEqual(readdirSync(join(storageDir, 'blobs')).sort(), [file.id, image.id].sort());
    assert.deepEqual(readdirSync(join(storageDir, 'meta')).sort(), [`${file.id}.json`, `${image.id}.json`].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeAttachmentName rejects traversal, control and invisible characters, and empty names', () => {
  assert.equal(sanitizeAttachmentName('report.pdf'), 'report.pdf');
  for (const bad of [
    '../etc/passwd', 'a/b', 'a\\b', '', '   ', '.', '..',
    'sub\x07dir/x', 'na\x00me', 'n\u0085ame', 'a\u202eb', 'l\u2028ine', 'p\u2029ar'
  ]) {
    assert.throws(() => sanitizeAttachmentName(bad), ChatAttachmentError, `expected rejection: ${JSON.stringify(bad)}`);
  }
  assert.throws(() => sanitizeAttachmentName(`${'x'.repeat(256)}.txt`), ChatAttachmentError);
  // A multi-byte name within the 255-byte cap passes.
  assert.equal(sanitizeAttachmentName('ümlaut image.PNG'), 'ümlaut image.PNG');
});

test('image magic-byte allow-list: png, jpeg, gif, webp are images; anything else is a file', async () => {
  assert.equal(sniffImageMime(pngBytes()), 'image/png');
  assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif');
  const webp = new Uint8Array(16);
  webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.equal(sniffImageMime(webp), 'image/webp');
  // SVG claiming image/*, and random bytes, are files.
  const svg = await storeChatAttachment('gah', 's', { name: 'icon.svg', mimeType: 'image/svg+xml', bytes: new TextEncoder().encode('<svg/>') }, { stateDir: tempStateDir() });
  assert.equal(svg.kind, 'file');
});

test('per-kind limits: images cap lower than files', async () => {
  const dir = tempStateDir();
  try {
    const oversizedImage = new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxImageBytes + 1);
    oversizedImage.set(pngBytes());
    await assert.rejects(
      () => storeChatAttachment('gah', 's', { name: 'big.png', mimeType: 'image/png', bytes: oversizedImage }, { stateDir: dir }),
      (error: unknown) => error instanceof ChatAttachmentError && /Images are limited/.test(error.message)
    );
    // A non-image at that size is fine up to the file cap.
    const bigFile = await storeChatAttachment('gah', 's', { name: 'big.bin', mimeType: null, bytes: new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxImageBytes + 1) }, { stateDir: dir });
    assert.equal(bigFile.kind, 'file');
    await assert.rejects(
      () => storeChatAttachment('gah', 's', { name: 'big2.bin', mimeType: null, bytes: new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 1) }, { stateDir: dir }),
      (error: unknown) => error instanceof ChatAttachmentError && /Files are limited/.test(error.message)
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('forged manifests and symlinks never read a file outside the session store', async () => {
  const dir = tempStateDir();
  try {
    const outside = join(dir, 'outside-secret.txt');
    writeFileSync(outside, 'server-secret');

    const storageDir = chatAttachmentsDir('gah', 'sess-1', { stateDir: dir });
    // A forged manifest in the meta namespace, naming a path and size of
    // the attacker's choosing, with the target blob symlinked outside.
    const forgedId = '0123456789abcdef';
    const metaPath = join(storageDir, 'meta');
    const blobsPath = join(storageDir, 'blobs');
    mkdirSync(metaPath, { recursive: true });
    mkdirSync(blobsPath, { recursive: true });
    writeFileSync(join(metaPath, `${forgedId}.json`), JSON.stringify({
      id: forgedId, name: 'x', mimeType: null, kind: 'image', uploadedBy: null,
      path: outside, size: 0
    }));
    symlinkSync(outside, join(blobsPath, forgedId));
    // A manifest whose file name is not a valid id is not read at all.
    writeFileSync(join(metaPath, 'evil.json'), JSON.stringify({ id: 'deadbeefdeadbeef', name: 'x', kind: 'file', mimeType: null, uploadedBy: null }));

    // Neither entry resolves: the store derives the bytes path from the
    // validated id alone, refuses symlinks, and takes no client path.
    assert.equal(listChatAttachments('gah', 'sess-1', { stateDir: dir }).length, 0);
    assert.throws(() => resolveChatAttachments('gah', 'sess-1', [forgedId], { stateDir: dir }), /no longer available/);
    assert.throws(() => resolveChatAttachments('gah', 'sess-1', ['not-an-id'], { stateDir: dir }), /not a valid attachment id/);
    assert.throws(() => resolveChatAttachments('gah', 'sess-1', ['aaaaaaaaaaaaaaaa'], { stateDir: dir }), /no longer available/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveChatAttachments names the missing id instead of silently dropping it', async () => {
  const dir = tempStateDir();
  try {
    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    assert.throws(() => resolveChatAttachments('gah', 'sess-1', [stored.id, '0000000000000000'], { stateDir: dir }), /0000000000000000.*no longer available/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateAttachmentBatch enforces the per-message count and size at send', () => {
  const one = { size: 1 };
  validateAttachmentBatch(Array.from({ length: CHAT_ATTACHMENT_LIMITS.maxPerMessage }, () => one));
  assert.throws(() => validateAttachmentBatch(Array.from({ length: CHAT_ATTACHMENT_LIMITS.maxPerMessage + 1 }, () => one)), /at most 20/);
  const half = { size: Math.ceil(CHAT_ATTACHMENT_LIMITS.maxMessageBytes / 2) };
  validateAttachmentBatch([half, half]);
  assert.throws(() => validateAttachmentBatch([half, half, half]), /per-message limit/);
});

test('deleteChatAttachment removes unsent uploads and refuses sent ones', async () => {
  const dir = tempStateDir();
  try {
    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    await deleteChatAttachment('gah', 'sess-1', stored.id, { stateDir: dir });
    assert.equal(listChatAttachments('gah', 'sess-1', { stateDir: dir }).length, 0);
    await assert.rejects(() => deleteChatAttachment('gah', 'sess-1', stored.id, { stateDir: dir }), /not found/);

    const sent = await storeChatAttachment('gah', 'sess-1', { name: 'b.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    const logged: ChatSessionEvent = {
      type: 'user/message', seq: 2, turn: 1, text: 'go', source: 'prompt', timestamp: 1,
      attachments: [{ id: sent.id, name: sent.name, mimeType: null, size: sent.size, kind: 'file' }]
    };
    appendEvents('gah', [{ type: 'turn/start', seq: 1, turn: 1, timestamp: 1 }, logged], { stateDir: dir, sessionId: 'sess-1' });
    await assert.rejects(() => deleteChatAttachment('gah', 'sess-1', sent.id, { stateDir: dir }), /belongs to the conversation/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unsent uploads expire by age; sent ones survive', async () => {
  const dir = tempStateDir();
  try {
    const stale = await storeChatAttachment('gah', 'sess-1', { name: 'old.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    const fresh = await storeChatAttachment('gah', 'sess-1', { name: 'new.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    const sent = await storeChatAttachment('gah', 'sess-1', { name: 'sent.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    const logged: ChatSessionEvent = {
      type: 'user/message', seq: 2, turn: 1, text: 'go', source: 'prompt', timestamp: 1,
      attachments: [{ id: sent.id, name: sent.name, mimeType: null, size: sent.size, kind: 'file' }]
    };
    appendEvents('gah', [{ type: 'turn/start', seq: 1, turn: 1, timestamp: 1 }, logged], { stateDir: dir, sessionId: 'sess-1' });
    // Age only the stale upload past the expiry window.
    const aged = Date.now() - CHAT_ATTACHMENT_LIMITS.unsentExpiryMs - 60_000;
    utimesSync(stale.path, aged / 1000, aged / 1000);
    utimesSync(sent.path, aged / 1000, aged / 1000);

    const removed = await expireUnsentChatAttachments('gah', 'sess-1', { stateDir: dir });
    assert.equal(removed, 1);
    const remaining = listChatAttachments('gah', 'sess-1', { stateDir: dir }).map((attachment) => attachment.name).sort();
    assert.deepEqual(remaining, ['new.txt', 'sent.txt']);
    // Session storage accounting follows the remaining bytes.
    assert.equal(sessionAttachmentBytes('gah', 'sess-1', { stateDir: dir }), 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publicAttachment strips the node-local path', async () => {
  const dir = tempStateDir();
  try {
    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    const shared = publicAttachment(stored);
    assert.deepEqual(Object.keys(shared).sort(), ['id', 'kind', 'mimeType', 'name', 'size']);
    assert.ok(!JSON.stringify(shared).includes(stored.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeChatAttachment moves a streamed temp file into the store', async () => {
  const dir = tempStateDir();
  try {
    const tempDir = mkdtempSync(join(tmpdir(), 'gah-attachment-finalize-'));
    try {
      const tempPath = join(tempDir, 'payload');
      writeFileSync(tempPath, pngBytes());
      const stored = await finalizeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: null, uploadedBy: null, tempPath }, { stateDir: dir });
      assert.equal(stored.kind, 'image');
      assert.equal(stored.mimeType, 'image/png');
      assert.ok(!existsSync(tempPath));
      assert.ok(existsSync(stored.path));
      assert.ok(stored.id.match(/^[0-9a-f]{16}$/));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('removeChatAttachments reclaims the session store', async () => {
  const dir = tempStateDir();
  try {
    await storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: new Uint8Array(2) }, { stateDir: dir });
    removeChatAttachments('gah', 'sess-1', { stateDir: dir });
    assert.equal(listChatAttachments('gah', 'sess-1', { stateDir: dir }).length, 0);
    assert.ok(!existsSync(chatAttachmentsDir('gah', 'sess-1', { stateDir: dir })));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a symlinked store component is refused: no read, no resolve, no delete through it', async () => {
  const dir = tempStateDir();
  const outside = mkdtempSync(join(tmpdir(), 'gah-attachment-outside-'));
  try {
    const real = await storeChatAttachment('gah', 'sess-1', { name: 'real.txt', mimeType: null, bytes: new TextEncoder().encode('real bytes') }, { stateDir: dir });
    // An attacker replaces the blobs DIRECTORY with a symlink to outside
    // storage whose leaf is a plain regular file: the old leaf-only check
    // would have read it. The whole store path must be verified instead.
    const storageDir = chatAttachmentsDir('gah', 'sess-1', { stateDir: dir });
    const blobs = join(storageDir, 'blobs');
    const victimId = 'feed0000feed0000';
    writeFileSync(join(outside, victimId), 'ATTACKER BYTES');
    rmSync(blobs, { recursive: true, force: true });
    symlinkSync(outside, blobs, 'dir');
    // A manifest for the planted id makes it look like a valid attachment.
    writeFileSync(join(storageDir, 'meta', `${victimId}.json`), `${JSON.stringify({ id: victimId, name: 'planted.txt', mimeType: null, kind: 'file', uploadedBy: null })}\n`);

    // Listing, resolving, reading and deleting all refuse the planted
    // file: nothing outside the session store is ever opened.
    assert.ok(!listChatAttachments('gah', 'sess-1', { stateDir: dir }).some((attachment) => attachment.id === victimId));
    await assert.rejects(async () => resolveChatAttachments('gah', 'sess-1', [victimId], { stateDir: dir }), /no longer available/);
    const { readAttachmentBytes } = await import('./chatAttachments.js');
    await assert.rejects(() => readAttachmentBytes({ path: join(blobs, victimId) }, { stateDir: dir }), /no longer available/);
    await assert.rejects(() => deleteChatAttachment('gah', 'sess-1', victimId, { stateDir: dir }), /not found/i);
    assert.equal(readFileSync(join(outside, victimId), 'utf8'), 'ATTACKER BYTES', 'the planted file survives untouched');
    // The real attachment (whose blob vanished with the directory swap)
    // reads as missing too -- never followed through the link.
    assert.ok(!listChatAttachments('gah', 'sess-1', { stateDir: dir }).some((attachment) => attachment.id === real.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a symlinked manifest is refused, not followed', async () => {
  const dir = tempStateDir();
  const outside = mkdtempSync(join(tmpdir(), 'gah-attachment-outside-'));
  try {
    const real = await storeChatAttachment('gah', 'sess-1', { name: 'real.txt', mimeType: null, bytes: new TextEncoder().encode('real bytes') }, { stateDir: dir });
    const storageDir = chatAttachmentsDir('gah', 'sess-1', { stateDir: dir });
    const forgedId = 'beef0000beef0000';
    writeFileSync(join(outside, 'forged.json'), `${JSON.stringify({ id: forgedId, name: 'forged.txt', mimeType: null, kind: 'file', uploadedBy: null })}\n`);
    symlinkSync(join(outside, 'forged.json'), join(storageDir, 'meta', `${forgedId}.json`));
    // A planted blob with the same id would make the forged manifest
    // deliverable; the symlinked manifest is skipped instead.
    writeFileSync(join(storageDir, 'blobs', forgedId), 'x');
    const listed = listChatAttachments('gah', 'sess-1', { stateDir: dir });
    assert.ok(listed.some((attachment) => attachment.id === real.id));
    assert.ok(!listed.some((attachment) => attachment.id === forgedId), 'a symlinked manifest never becomes an attachment');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('concurrent finalizes cannot overshoot the session quota', async () => {
  const dir = tempStateDir();
  try {
    // Fill the session so exactly one more per-file-max upload fits.
    const fill = new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes - 1024);
    const fills = Math.floor(CHAT_ATTACHMENT_LIMITS.maxSessionBytes / CHAT_ATTACHMENT_LIMITS.maxFileBytes) - 1;
    for (let index = 0; index < fills; index += 1) {
      await storeChatAttachment('gah', 'sess-1', { name: `fill${index}.bin`, mimeType: null, bytes: fill }, { stateDir: dir });
    }
    // Two uploads that each fit individually race for the last slice: the
    // commit-time recheck under the store lock lets exactly one through.
    const results = await Promise.allSettled([
      storeChatAttachment('gah', 'sess-1', { name: 'a.bin', mimeType: null, bytes: fill }, { stateDir: dir }),
      storeChatAttachment('gah', 'sess-1', { name: 'b.bin', mimeType: null, bytes: fill }, { stateDir: dir })
    ]);
    const settled = results.map((result) => result.status);
    assert.ok(settled.includes('fulfilled'), 'one upload lands');
    assert.ok(settled.includes('rejected'), 'the other is refused');
    const rejected = results.find((result) => result.status === 'rejected');
    assert.match((rejected as PromiseRejectedResult).reason instanceof Error ? (rejected as PromiseRejectedResult).reason.message : String((rejected as PromiseRejectedResult).reason), /storage is full/);
    assert.ok(sessionAttachmentBytes('gah', 'sess-1', { stateDir: dir }) <= CHAT_ATTACHMENT_LIMITS.maxSessionBytes, 'the quota is never exceeded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an interrupted finalize leaves no orphan billed to the node quota, and expiry reclaims it', async () => {
  const dir = tempStateDir();
  try {
    const real = await storeChatAttachment('gah', 'sess-1', { name: 'real.txt', mimeType: null, bytes: new TextEncoder().encode('x') }, { stateDir: dir });
    // Crash simulation: a blob moved into place whose manifest never landed.
    const orphanId = 'dead1111dead1111';
    writeFileSync(join(chatAttachmentsDir('gah', 'sess-1', { stateDir: dir }), 'blobs', orphanId), 'orphaned bytes');
    const { totalAttachmentBytes } = await import('./chatAttachments.js');
    const before = totalAttachmentBytes({ stateDir: dir });
    assert.equal(before, real.size, 'an orphaned blob is invisible to every quota');
    assert.equal(sessionAttachmentBytes('gah', 'sess-1', { stateDir: dir }), real.size);
    // Expiry (which runs before capacity decisions) reclaims the orphan.
    const removed = await expireUnsentChatAttachments('gah', 'sess-1', { stateDir: dir });
    assert.ok(removed >= 1);
    assert.ok(!existsSync(join(chatAttachmentsDir('gah', 'sess-1', { stateDir: dir }), 'blobs', orphanId)));
    assert.equal(listChatAttachments('gah', 'sess-1', { stateDir: dir }).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the store lock serializes deletion against a held critical section', async () => {
  const dir = tempStateDir();
  try {
    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: new Uint8Array([1]) }, { stateDir: dir });
    const { withAttachmentStoreLock } = await import('./chatAttachments.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holding = withAttachmentStoreLock(() => held);
    let deleteSettled = false;
    const deleting = deleteChatAttachment('gah', 'sess-1', stored.id, { stateDir: dir }).then(() => { deleteSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(deleteSettled, false, 'the delete waits for the held section');
    release();
    await holding;
    await deleting;
    assert.equal(listChatAttachments('gah', 'sess-1', { stateDir: dir }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
