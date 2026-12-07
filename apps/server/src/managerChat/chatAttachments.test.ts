import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHAT_ATTACHMENT_LIMITS,
  ChatAttachmentError,
  createUploadTempDir,
  deleteChatAttachment,
  expireUnsentChatAttachments,
  finalizeChatAttachment,
  listChatAttachments,
  loadChatAttachments,
  reclaimAndCheckUploadCapacity,
  removeChatAttachments,
  sanitizeAttachmentName,
  sniffImageMime,
  storeChatAttachment,
  sweepChatAttachmentsAtStartup,
  totalAttachmentBytes,
  validateAttachmentBatch,
  withAttachmentStoreLock,
  type ChatAttachmentPrincipal
} from './chatAttachments.js';
import { appendEvents } from './sessionLog.js';
import type { ChatAttachment } from '@git-agent-harness/contracts';

const OWNER: ChatAttachmentPrincipal = { kind: 'owner' };
const text = (value: string) => new TextEncoder().encode(value);

function pngBytes(size = 32): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
}

async function withStore(run: (opts: { stateDir: string }, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gah-chat-attachments-'));
  try {
    await run({ stateDir: join(dir, 'chat') }, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

const sessionDir = (opts: { stateDir: string }, profile: string, sessionId: string) =>
  join(opts.stateDir, `project-${profile}`, `session-${sessionId}`, 'attachments');

function logSent(opts: { stateDir: string }, profile: string, sessionId: string, attachment: ChatAttachment): void {
  appendEvents(profile, [
    { type: 'turn/start', seq: 1, turn: 1, timestamp: 1 },
    { type: 'user/message', seq: 2, turn: 1, text: 'go', source: 'prompt', timestamp: 1, attachments: [attachment] }
  ], { stateDir: opts.stateDir, sessionId });
}

function age(opts: { stateDir: string }, profile: string, sessionId: string, id: string): void {
  const aged = (Date.now() - CHAT_ATTACHMENT_LIMITS.unsentExpiryMs - 60_000) / 1000;
  utimesSync(join(sessionDir(opts, profile, sessionId), 'blobs', id), aged, aged);
}

test('store + load round trip: descriptors carry no path, bytes come back, kind comes from the bytes', () => withStore(async (opts) => {
  const image = await storeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: 'image/svg+xml', bytes: pngBytes() }, opts);
  const file = await storeChatAttachment('gah', 'sess-1', { name: 'notes.txt', mimeType: 'text/plain', bytes: text('hello') }, opts);
  assert.equal(image.kind, 'image');
  assert.equal(image.mimeType, 'image/png');
  assert.equal(file.kind, 'file');
  assert.deepEqual(Object.keys(image).sort(), ['id', 'kind', 'mimeType', 'name', 'size']);

  const loaded = loadChatAttachments('gah', 'sess-1', [file.id, image.id], OWNER, { strict: true, ...opts });
  assert.equal(loaded[0].data.toString('utf8'), 'hello');
  assert.equal(loaded[1].data.byteLength, 32);
  assert.ok(!('path' in loaded[0]));
  const dir = sessionDir(opts, 'gah', 'sess-1');
  assert.deepEqual(readdirSync(join(dir, 'blobs')).sort(), [file.id, image.id].sort());
  assert.deepEqual(readdirSync(join(dir, 'meta')).sort(), [`${file.id}.json`, `${image.id}.json`].sort());
}));

test('sanitizeAttachmentName rejects traversal, control and invisible characters, and empty names', () => {
  assert.equal(sanitizeAttachmentName('report.txt'), 'report.txt');
  for (const bad of ['../etc/passwd', 'a/b', 'a\\b', '', '   ', '.', '..', 'na\x00me', 'n\u0085ame', 'a\u202eb', 'l\u2028ine', 'p\u2029ar']) {
    assert.throws(() => sanitizeAttachmentName(bad), ChatAttachmentError, `expected rejection: ${JSON.stringify(bad)}`);
  }
  assert.throws(() => sanitizeAttachmentName(`${'x'.repeat(256)}.txt`), ChatAttachmentError);
  assert.equal(sanitizeAttachmentName('ümlaut image.PNG'), 'ümlaut image.PNG');
});

test('magic bytes decide images (with the smaller cap); other files must be UTF-8 text', () => withStore(async (opts) => {
  assert.equal(sniffImageMime(pngBytes()), 'image/png');
  assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif');
  const webp = new Uint8Array(16);
  webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.equal(sniffImageMime(webp), 'image/webp');
  // An SVG claiming image/* is text, never an image block.
  const svg = await storeChatAttachment('gah', 's', { name: 'icon.svg', mimeType: 'image/svg+xml', bytes: text('<svg/>') }, opts);
  assert.equal(svg.kind, 'file');
  assert.equal(svg.mimeType, 'text/plain');
  // Binary that is not an allowed image is refused (no path-free channel).
  for (const bytes of [new Uint8Array([0xff, 0xfe, 0x00]), new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00])]) {
    await assert.rejects(() => storeChatAttachment('gah', 's', { name: 'x.bin', mimeType: null, bytes }, opts), /Only images .* and UTF-8 text/);
  }
  const oversizedImage = new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxImageBytes + 1);
  oversizedImage.set(pngBytes());
  await assert.rejects(() => storeChatAttachment('gah', 's', { name: 'big.png', mimeType: 'image/png', bytes: oversizedImage }, opts), /Images are limited/);
  const bigText = await storeChatAttachment('gah', 's', { name: 'big.txt', mimeType: null, bytes: new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxImageBytes + 1).fill(0x61) }, opts);
  assert.equal(bigText.kind, 'file');
  await assert.rejects(() => storeChatAttachment('gah', 's', { name: 'huge.txt', mimeType: null, bytes: new Uint8Array(CHAT_ATTACHMENT_LIMITS.maxFileBytes + 1).fill(0x61) }, opts), /Files are limited/);
}));

test('forged manifests never become attachments, in any variant', () => withStore(async (opts, root) => {
  const outside = join(root, 'outside-secret.txt');
  writeFileSync(outside, 'server-secret');
  // 1. An upload whose bytes are a manifest, named *.json, stays a blob.
  const forgedId = '0123456789abcdef';
  const upload = await storeChatAttachment('gah', 'sess-1', { name: `${forgedId}.json`, mimeType: 'application/json', bytes: text(JSON.stringify({ id: forgedId, name: 'x', mimeType: null, kind: 'image', uploadedBy: null, path: outside })) }, opts);
  assert.deepEqual(listChatAttachments('gah', 'sess-1', opts).map((attachment) => attachment.id), [upload.id]);
  const dir = sessionDir(opts, 'gah', 'sess-1');
  // 2. A planted manifest whose blob is a symlink to an outside file.
  writeFileSync(join(dir, 'meta', `${forgedId}.json`), JSON.stringify({ id: forgedId, name: 'x', mimeType: null, kind: 'file', uploadedBy: null }));
  symlinkSync(outside, join(dir, 'blobs', forgedId));
  // 3. A manifest whose file name is not an id; 4. an id mismatch; 5. a
  // manifest copied from another session without its blob; 6. an oversize
  // manifest; 7. a manifest that is a directory.
  writeFileSync(join(dir, 'meta', 'evil.json'), JSON.stringify({ id: 'deadbeefdeadbeef', name: 'x', kind: 'file', mimeType: null, uploadedBy: null }));
  writeFileSync(join(dir, 'blobs', 'deadbeefdeadbeef'), 'x');
  writeFileSync(join(dir, 'meta', 'aaaaaaaaaaaaaaaa.json'), JSON.stringify({ id: 'bbbbbbbbbbbbbbbb', name: 'x', kind: 'file', mimeType: null, uploadedBy: null }));
  writeFileSync(join(dir, 'blobs', 'aaaaaaaaaaaaaaaa'), 'x');
  const other = await storeChatAttachment('gah', 'sess-2', { name: 'other.txt', mimeType: null, bytes: text('other') }, opts);
  writeFileSync(join(dir, 'meta', `${other.id}.json`), readFileSync(join(sessionDir(opts, 'gah', 'sess-2'), 'meta', `${other.id}.json`)));
  writeFileSync(join(dir, 'meta', 'cccccccccccccccc.json'), `${JSON.stringify({ id: 'cccccccccccccccc', name: 'x', kind: 'file', mimeType: null, uploadedBy: null })}${' '.repeat(5000)}`);
  writeFileSync(join(dir, 'blobs', 'cccccccccccccccc'), 'x');
  mkdirSync(join(dir, 'meta', 'dddddddddddddddd.json'));
  writeFileSync(join(dir, 'blobs', 'dddddddddddddddd'), 'x');

  assert.deepEqual(listChatAttachments('gah', 'sess-1', opts).map((attachment) => attachment.id), [upload.id]);
  for (const id of [forgedId, 'deadbeefdeadbeef', 'aaaaaaaaaaaaaaaa', other.id, 'cccccccccccccccc', 'dddddddddddddddd']) {
    assert.throws(() => loadChatAttachments('gah', 'sess-1', [id], OWNER, { strict: true, ...opts }), /no longer available/);
  }
  assert.throws(() => loadChatAttachments('gah', 'sess-1', ['../../x'], OWNER, { strict: true, ...opts }), /not a valid attachment id/);
  assert.equal(readFileSync(outside, 'utf8'), 'server-secret');
}));

test('every directory in the store path is verified: a symlink at any level is never followed', () => withStore(async (opts, root) => {
  for (const level of ['base', 'project', 'session', 'attachments', 'blobs', 'meta'] as const) {
    rmSync(opts.stateDir, { recursive: true, force: true });
    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'real.txt', mimeType: null, bytes: text('real') }, opts);
    const paths = {
      base: opts.stateDir,
      project: join(opts.stateDir, 'project-gah'),
      session: join(opts.stateDir, 'project-gah', 'session-sess-1'),
      attachments: sessionDir(opts, 'gah', 'sess-1'),
      blobs: join(sessionDir(opts, 'gah', 'sess-1'), 'blobs'),
      meta: join(sessionDir(opts, 'gah', 'sess-1'), 'meta')
    };
    // Move the real directory aside and put a symlink to it in its place:
    // every file behind the link is otherwise valid.
    const moved = join(root, `moved-${level}`);
    rmSync(moved, { recursive: true, force: true });
    const { renameSync } = await import('node:fs');
    renameSync(paths[level], moved);
    symlinkSync(moved, paths[level], 'dir');
    const aged = (Date.now() - CHAT_ATTACHMENT_LIMITS.unsentExpiryMs - 60_000) / 1000;
    const behind = join(moved, ...{ base: ['project-gah', 'session-sess-1', 'attachments'], project: ['session-sess-1', 'attachments'], session: ['attachments'], attachments: [], blobs: [], meta: [] }[level]);
    const blobBehind = level === 'blobs' ? join(behind, stored.id) : level === 'meta' ? join(paths.blobs, stored.id) : join(behind, 'blobs', stored.id);
    utimesSync(blobBehind, aged, aged);
    // An id-shaped orphan behind the link, which the orphan sweep would remove.
    const orphan = level === 'meta' ? join(paths.blobs, 'eeeeeeeeeeeeeeee') : join(level === 'blobs' ? behind : join(behind, 'blobs'), 'eeeeeeeeeeeeeeee');
    if (level !== 'meta') writeFileSync(orphan, 'victim');

    assert.equal(listChatAttachments('gah', 'sess-1', opts).length, 0, `${level}: listing refuses`);
    assert.throws(() => loadChatAttachments('gah', 'sess-1', [stored.id], OWNER, { strict: true, ...opts }), /no longer available/, `${level}: load refuses`);
    await assert.rejects(() => deleteChatAttachment('gah', 'sess-1', stored.id, OWNER, opts), /not found/, `${level}: delete refuses`);
    await expireUnsentChatAttachments('gah', 'sess-1', opts);
    await sweepChatAttachmentsAtStartup(opts);
    removeChatAttachments('gah', 'sess-1', opts);
    assert.ok(existsSync(level === 'meta' ? join(moved, `${stored.id}.json`) : blobBehind), `${level}: nothing behind the link is deleted`);
    if (level !== 'meta') assert.ok(existsSync(orphan), `${level}: the orphan sweep does not delete behind the link`);
    rmSync(paths[level], { force: true });
    rmSync(moved, { recursive: true, force: true });
  }
}));

test('type and size are enforced on the opened handle for reads and deletions', () => withStore(async (opts) => {
  const image = await storeChatAttachment('gah', 'sess-1', { name: 'a.png', mimeType: null, bytes: pngBytes() }, opts);
  const dir = sessionDir(opts, 'gah', 'sess-1');
  // A blob that grew past its kind's cap after upload is neither read nor
  // deleted as if it were the stored attachment.
  appendFileSync(join(dir, 'blobs', image.id), Buffer.alloc(CHAT_ATTACHMENT_LIMITS.maxImageBytes));
  assert.throws(() => loadChatAttachments('gah', 'sess-1', [image.id], OWNER, { strict: true, ...opts }), /no longer available/);
  await assert.rejects(() => deleteChatAttachment('gah', 'sess-1', image.id, OWNER, opts), /not found/);
  age(opts, 'gah', 'sess-1', image.id);
  await expireUnsentChatAttachments('gah', 'sess-1', opts);
  assert.ok(existsSync(join(dir, 'blobs', image.id)), 'expiry does not delete an oversized file');
  // A non-regular orphan (a directory named like an id) is left alone too.
  mkdirSync(join(dir, 'blobs', 'eeeeeeeeeeeeeeee'));
  await sweepChatAttachmentsAtStartup(opts);
  assert.ok(existsSync(join(dir, 'blobs', 'eeeeeeeeeeeeeeee')));
}));

test('validateAttachmentBatch enforces the per-message count and size at send', () => {
  const one = { size: 1 };
  validateAttachmentBatch(Array.from({ length: CHAT_ATTACHMENT_LIMITS.maxPerMessage }, () => one));
  assert.throws(() => validateAttachmentBatch(Array.from({ length: CHAT_ATTACHMENT_LIMITS.maxPerMessage + 1 }, () => one)), /at most 20/);
  const half = { size: Math.ceil(CHAT_ATTACHMENT_LIMITS.maxMessageBytes / 2) };
  validateAttachmentBatch([half, half]);
  assert.throws(() => validateAttachmentBatch([half, half, half]), /per-message limit/);
});

test('per-principal access: load and delete follow mayUseAttachment', () => withStore(async (opts) => {
  const phone: ChatAttachmentPrincipal = { kind: 'device', id: 'phone' };
  const tablet: ChatAttachmentPrincipal = { kind: 'device', id: 'tablet' };
  const gitlab: ChatAttachmentPrincipal = { kind: 'device', id: 'gl-user' };
  const fromPhone = await storeChatAttachment('gah', 's', { name: 'p.txt', mimeType: null, bytes: text('p'), principal: phone }, opts);
  const fromGitlab = await storeChatAttachment('gah', 's', { name: 'g.txt', mimeType: null, bytes: text('g'), principal: gitlab }, opts);
  await assert.rejects(() => storeChatAttachment('gah', 's', { name: 'c.txt', mimeType: null, bytes: text('c'), principal: { kind: 'credentialless' } }, opts), /paired or owner/);

  const load = (principal: ChatAttachmentPrincipal, id: string) => loadChatAttachments('gah', 's', [id], principal, { strict: true, ...opts });
  assert.equal(load(OWNER, fromPhone.id).length, 1, 'the owner uses a paired device\'s upload');
  assert.equal(load(phone, fromPhone.id).length, 1);
  assert.throws(() => load(tablet, fromPhone.id), /another principal/);
  assert.throws(() => load(gitlab, fromPhone.id), /another principal/, 'a GitLab identity is its own principal');
  assert.equal(load(gitlab, fromGitlab.id).length, 1);
  assert.throws(() => load(phone, fromGitlab.id), /another principal/);
  assert.throws(() => load({ kind: 'credentialless' }, fromPhone.id), /Trusted-LAN/);
  assert.deepEqual(loadChatAttachments('gah', 's', [fromPhone.id, fromGitlab.id], tablet, { strict: false, ...opts }), [], 'replay skips foreign ids');

  await assert.rejects(() => deleteChatAttachment('gah', 's', fromPhone.id, tablet, opts), /another principal/);
  await assert.rejects(() => deleteChatAttachment('gah', 's', fromPhone.id, { kind: 'credentialless' }, opts), /another principal/);
  await deleteChatAttachment('gah', 's', fromPhone.id, OWNER, opts);
  await deleteChatAttachment('gah', 's', fromGitlab.id, gitlab, opts);
  assert.equal(listChatAttachments('gah', 's', opts).length, 0);
}));

test('deleteChatAttachment removes unsent uploads and refuses sent ones', () => withStore(async (opts) => {
  const stored = await storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: text('a') }, opts);
  await deleteChatAttachment('gah', 'sess-1', stored.id, OWNER, opts);
  await assert.rejects(() => deleteChatAttachment('gah', 'sess-1', stored.id, OWNER, opts), /not found/);
  const sent = await storeChatAttachment('gah', 'sess-1', { name: 'b.txt', mimeType: null, bytes: text('b') }, opts);
  logSent(opts, 'gah', 'sess-1', sent);
  await assert.rejects(() => deleteChatAttachment('gah', 'sess-1', sent.id, OWNER, opts), /belongs to the conversation/);
}));

test('unsent uploads expire by age; sent ones survive', () => withStore(async (opts) => {
  const stale = await storeChatAttachment('gah', 'sess-1', { name: 'old.txt', mimeType: null, bytes: text('o') }, opts);
  await storeChatAttachment('gah', 'sess-1', { name: 'new.txt', mimeType: null, bytes: text('n') }, opts);
  const sent = await storeChatAttachment('gah', 'sess-1', { name: 'sent.txt', mimeType: null, bytes: text('s') }, opts);
  logSent(opts, 'gah', 'sess-1', sent);
  age(opts, 'gah', 'sess-1', stale.id);
  age(opts, 'gah', 'sess-1', sent.id);
  await expireUnsentChatAttachments('gah', 'sess-1', opts);
  assert.deepEqual(listChatAttachments('gah', 'sess-1', opts).map((attachment) => attachment.name).sort(), ['new.txt', 'sent.txt']);
}));

test('an expired draft in another session is reclaimed before the node quota refuses an upload', () => withStore(async (opts) => {
  await withLimits({ maxTotalBytes: 8 }, async () => {
    const draft = await storeChatAttachment('gah', 'other', { name: 'a.txt', mimeType: null, bytes: text('12345678') }, opts);
    await assert.rejects(() => reclaimAndCheckUploadCapacity('gah', 'mine', opts), /node's attachment storage is full/, 'a live draft still counts');
    age(opts, 'gah', 'other', draft.id);
    await reclaimAndCheckUploadCapacity('gah', 'mine', opts);
    assert.equal(listChatAttachments('gah', 'other', opts).length, 0);
  });
}));

test('concurrent uploads hold both quotas: exactly one of two lands', () => withStore(async (opts) => {
  await withLimits({ maxSessionBytes: 12 }, async () => {
    const results = await Promise.allSettled([
      storeChatAttachment('gah', 's', { name: 'a.txt', mimeType: null, bytes: text('aaaaaaaa') }, opts),
      storeChatAttachment('gah', 's', { name: 'b.txt', mimeType: null, bytes: text('bbbbbbbb') }, opts)
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
    assert.match(String((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason), /conversation's attachment storage is full/);
  });
  await withLimits({ maxTotalBytes: 20 }, async () => {
    const results = await Promise.allSettled([
      storeChatAttachment('gah', 'x', { name: 'a.txt', mimeType: null, bytes: text('aaaaaaaa') }, opts),
      storeChatAttachment('gah', 'y', { name: 'b.txt', mimeType: null, bytes: text('bbbbbbbb') }, opts)
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
    assert.ok(totalAttachmentBytes(opts) <= 20);
  });
}));

test('startup sweep reclaims crash leftovers and keeps everything live', () => withStore(async (opts) => {
  const kept = await storeChatAttachment('gah', 's', { name: 'kept.txt', mimeType: null, bytes: text('k') }, opts);
  const sent = await storeChatAttachment('gah', 's', { name: 'sent.txt', mimeType: null, bytes: text('s') }, opts);
  const expired = await storeChatAttachment('gah', 's', { name: 'old.txt', mimeType: null, bytes: text('o') }, opts);
  logSent(opts, 'gah', 's', sent);
  age(opts, 'gah', 's', sent.id);
  age(opts, 'gah', 's', expired.id);
  const dir = sessionDir(opts, 'gah', 's');
  writeFileSync(join(dir, 'blobs', '1111111111111111'), 'orphan');
  writeFileSync(join(dir, 'meta', '2222222222222222.json.tmp'), '{');
  const upload = createUploadTempDir(opts);
  writeFileSync(join(upload, 'payload'), 'half an upload');
  // An orphan blob is invisible to the quota before the sweep.
  assert.equal(totalAttachmentBytes(opts), 3);

  await sweepChatAttachmentsAtStartup(opts);
  assert.deepEqual(listChatAttachments('gah', 's', opts).map((attachment) => attachment.id).sort(), [kept.id, sent.id].sort());
  assert.deepEqual(readdirSync(join(dir, 'blobs')).sort(), [kept.id, sent.id].sort());
  assert.deepEqual(readdirSync(join(dir, 'meta')).sort(), [`${kept.id}.json`, `${sent.id}.json`].sort());
  assert.ok(!existsSync(upload));
}));

test('finalize moves a streamed temp file into the store; removeChatAttachments reclaims the session', () => withStore(async (opts) => {
  const tempPath = join(createUploadTempDir(opts), 'payload');
  writeFileSync(tempPath, pngBytes());
  const stored = await finalizeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: null, principal: OWNER, tempPath }, opts);
  assert.equal(stored.kind, 'image');
  assert.ok(!existsSync(tempPath));
  removeChatAttachments('gah', 'sess-1', opts);
  assert.ok(!existsSync(sessionDir(opts, 'gah', 'sess-1')));
}));

test('the store lock serializes deletion against a held critical section', () => withStore(async (opts) => {
  const stored = await storeChatAttachment('gah', 'sess-1', { name: 'a.txt', mimeType: null, bytes: text('a') }, opts);
  let release!: () => void;
  const holding = withAttachmentStoreLock(() => new Promise<void>((resolve) => { release = resolve; }));
  let deleteSettled = false;
  const deleting = deleteChatAttachment('gah', 'sess-1', stored.id, OWNER, opts).then(() => { deleteSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(deleteSettled, false, 'the delete waits for the held section');
  release();
  await holding;
  await deleting;
  assert.equal(listChatAttachments('gah', 'sess-1', opts).length, 0);
}));
