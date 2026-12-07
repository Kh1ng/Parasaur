/**
 * Chat attachment storage (manager chat).
 *
 * Uploaded files live under the chat session's own storage directory -- the
 * same `project-<profile>/session-<sessionId>/` directory the event log and
 * archive patches use. They are reclaimed with the session (archiveSession)
 * and unsent uploads expire by age.
 *
 * Trust boundary: bytes and metadata live in separate namespaces
 * (`blobs/<id>`, `meta/<id>.json`), and everything on disk is named by a
 * server-generated id; the display name stays inside the manifest. Every
 * read and every deletion goes through one verified open: each directory
 * from the state base down must be a real directory (no symlink), the file
 * is opened no-follow, its type and size are checked on the opened handle,
 * and the handle must still be the file at the verified path afterwards.
 * Node-local paths never leave this module: callers get descriptors and
 * bytes, never a path.
 *
 * Store lock: quota decisions, finalization, deletion, expiry and the send
 * path's resolve-read-log section run under one in-process lock, so
 * concurrent uploads cannot overshoot a quota and a discard can never
 * delete bytes a send is about to log.
 */

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { ChatAttachment } from '@git-agent-harness/contracts';
import { readLog } from './sessionLog.js';
import { chatSessionStoreOptions, CHAT_SESSION_ID, stateBase } from './chatSessions.js';

/** Enforced limits, shared by the upload endpoint and the send boundary.
 * Mutable only so tests can shrink them. */
export const CHAT_ATTACHMENT_LIMITS: Record<'maxPerMessage' | 'maxFileBytes' | 'maxImageBytes' | 'maxMessageBytes' | 'maxSessionBytes' | 'maxTotalBytes' | 'maxInFlightBytes' | 'uploadDeadlineMs' | 'unsentExpiryMs', number> = {
  /** Maximum attachments one message may carry (enforced at send). */
  maxPerMessage: 20,
  /** Maximum size of a single uploaded file. */
  maxFileBytes: 10 * 1024 * 1024,
  /** Maximum size of a single image (providers reject larger images). */
  maxImageBytes: 5 * 1024 * 1024,
  /** Maximum combined size of one message's attachments (enforced at send). */
  maxMessageBytes: 50 * 1024 * 1024,
  /** Durable per-session storage quota for attachment bytes. */
  maxSessionBytes: 200 * 1024 * 1024,
  /** Durable node-wide storage quota for attachment bytes. */
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
  /** Total bytes concurrent uploads may hold before new ones are refused. */
  maxInFlightBytes: 100 * 1024 * 1024,
  /** One upload must finish streaming within this window. */
  uploadDeadlineMs: 60_000,
  /** Unreferenced (never-sent) uploads are reclaimed after this age. */
  unsentExpiryMs: 24 * 60 * 60_000
};

const ATTACHMENT_ID = /^[0-9a-f]{16}$/;
const MAX_NAME_BYTES = 255;
const MAX_MANIFEST_BYTES = 4096;
/** Upload temp files live inside the store (same filesystem as the blobs,
 * so the final rename never crosses devices; swept at startup). */
const UPLOADS_DIR = 'attachment-uploads';

/** A user-safe attachment error: the message is stable and never carries a
 * node-local path. Anything else is an internal failure callers map to a
 * generic message. */
export class ChatAttachmentError extends Error {
  constructor(
    message: string,
    /** HTTP shape the route maps this to: 400 (invalid), 413 (too large /
     * quota), 404 (missing), 403 (forbidden) or 409 (conflict). */
    readonly code: 'invalid' | 'too_large' | 'quota' | 'missing' | 'forbidden' | 'conflict' = 'invalid'
  ) {
    super(message);
  }
}

const missing = () => new ChatAttachmentError('The attachment is no longer available. It may have been removed or reclaimed.', 'missing');

/** Server-generated attachment ids: the only client-accepted id shape. */
export function isAttachmentId(id: string): boolean {
  return ATTACHMENT_ID.test(id);
}

/** Who acts on an attachment. A GitLab identity authenticates as its
 * mapped paired controller, so it is a `device` here -- never the owner. */
export type ChatAttachmentPrincipal =
  | { kind: 'owner' }
  | { kind: 'device'; id: string }
  | { kind: 'credentialless' };

/** The one access rule for attachments (upload, discard, send, replay,
 * history): the owner may use anything, including a paired device's
 * upload in a shared chat; a device or identity only its own; a
 * credentialless trusted-LAN client nothing. */
export function mayUseAttachment(principal: ChatAttachmentPrincipal, uploadedBy: string | null): boolean {
  if (principal.kind === 'owner') return true;
  if (principal.kind === 'credentialless') return false;
  return uploadedBy === principal.id;
}

/** The uploader id recorded for a principal: null = owner. */
export function uploaderId(principal: ChatAttachmentPrincipal): string | null {
  if (principal.kind === 'credentialless') throw new ChatAttachmentError('Attachments require a paired or owner session.', 'forbidden');
  return principal.kind === 'owner' ? null : principal.id;
}

const storeLock: { tail: Promise<unknown> } = { tail: Promise.resolve() };

/** The store's single in-process lock. Not re-entrant: helpers suffixed
 * `Locked` assume the caller holds it. */
export async function withAttachmentStoreLock<T>(action: () => T | Promise<T>): Promise<T> {
  const run = storeLock.tail.then(action);
  storeLock.tail = run.then(() => undefined, () => undefined);
  return run;
}

/** Validates a sender-provided file name. Throws a user-safe error for
 * anything that could traverse, hijack rendering, or mislead a reader. */
export function sanitizeAttachmentName(name: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new ChatAttachmentError('Attachment name is required.');
  }
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) {
    throw new ChatAttachmentError(`Attachment name is longer than ${MAX_NAME_BYTES} bytes.`);
  }
  // Control (C0+C1), format (bidi overrides, joiners) and line separators.
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) {
    throw new ChatAttachmentError('Attachment name contains control or invisible characters.');
  }
  if (name.includes('\\') || name.includes('/') || name === '.' || name === '..') {
    throw new ChatAttachmentError('Attachment name must be a plain file name without path components.');
  }
  return name;
}

/** Allowed image types, decided from the bytes' magic signature -- never
 * the client's MIME claim. */
export function sniffImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  const startsWith = (...signature: number[]): boolean => signature.every((byte, index) => bytes[index] === byte);
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (startsWith(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (startsWith(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (startsWith(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

// --- Verified filesystem access -------------------------------------------

/** The state base with its ancestors resolved: every component from here
 * down is checked, the base itself included. */
function storeRoot(opts?: { stateDir?: string }, create = false): string {
  const base = stateBase(opts ?? chatSessionStoreOptions);
  if (create) mkdirSync(dirname(base), { recursive: true });
  return join(realpathSync(dirname(base)), basename(base));
}

/** Walks `segments` below `root` (root included): each must be a real
 * directory, not a symlink. `create` makes missing ones (mode 0700). */
function verifiedDir(root: string, segments: string[], create = false): string {
  let current = root;
  for (const segment of ['', ...segments]) {
    if (segment) current = join(current, segment);
    if (create) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    let info;
    try {
      info = lstatSync(current);
    } catch {
      throw missing();
    }
    if (!info.isDirectory()) throw missing();
  }
  return current;
}

/** One session's store: its two leaf directories, verified on every use. */
interface SessionStore {
  blobs: string;
  meta: string;
  /** Re-verifies the whole directory chain (root down to both leaves). */
  verify(): void;
}

function sessionSegments(profile: string, sessionId: string): string[] {
  if (!CHAT_SESSION_ID.test(sessionId)) throw new ChatAttachmentError('Invalid chat session identity.');
  return [`project-${encodeURIComponent(profile)}`, `session-${encodeURIComponent(sessionId)}`, 'attachments'];
}

/** Opens one session's store. Null when it does not exist yet (and
 * `create` is false); a tampered chain throws a missing-attachment error. */
function sessionStore(profile: string, sessionId: string, opts?: { stateDir?: string }, create = false): SessionStore | null {
  const segments = sessionSegments(profile, sessionId);
  let root: string;
  try {
    root = storeRoot(opts, create);
  } catch {
    if (create) throw missing();
    return null;
  }
  const verify = (createMissing = false) => {
    verifiedDir(root, [...segments, 'blobs'], createMissing);
    verifiedDir(root, [...segments, 'meta'], createMissing);
  };
  try {
    verify(create);
  } catch (error) {
    if (create) throw error;
    // Absent store = no attachments; a symlinked component reads the same.
    return null;
  }
  const dir = join(root, ...segments);
  return { blobs: join(dir, 'blobs'), meta: join(dir, 'meta'), verify: () => verify() };
}

/** Opens a store file no-follow after verifying its directory chain, then
 * checks type and size on the handle and that the handle is still the file
 * at the verified path. The caller closes the descriptor. */
function openStoreFile(store: SessionStore, dir: string, name: string, maxBytes: number): { fd: number; size: number; mtimeMs: number } {
  store.verify();
  const path = join(dir, name);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw missing();
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) throw missing();
    store.verify();
    const linked = lstatSync(path);
    if (linked.ino !== info.ino || linked.dev !== info.dev) throw missing();
    return { fd, size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    closeSync(fd);
    throw error instanceof ChatAttachmentError ? error : missing();
  }
}

/** Reads at most `maxBytes` from an open descriptor; a file that grew past
 * the bound since it was checked is refused, never read in full. */
function readBounded(fd: number, maxBytes: number): Buffer {
  const buffer = Buffer.alloc(maxBytes + 1);
  let length = 0;
  for (;;) {
    const read = readSync(fd, buffer, length, buffer.length - length, length);
    if (read === 0) break;
    length += read;
    if (length > maxBytes) throw missing();
  }
  return buffer.subarray(0, length);
}

/** Deletes a store file through the same verified open: type and size are
 * checked on the handle before the unlink. */
function removeStoreFile(store: SessionStore, dir: string, name: string, maxBytes: number): void {
  const { fd } = openStoreFile(store, dir, name, maxBytes);
  closeSync(fd);
  store.verify();
  unlinkSync(join(dir, name));
}

// --- Descriptors -----------------------------------------------------------

/** Display metadata only: never a path, never a size. */
interface AttachmentManifest {
  id: string;
  name: string;
  mimeType: string | null;
  kind: 'image' | 'file';
  /** Uploading principal: null = owner, otherwise a device/identity id. */
  uploadedBy: string | null;
}

/** A stored attachment: the public descriptor, its uploader, and the age
 * expiry needs. */
export interface StoredAttachment extends ChatAttachment {
  uploadedBy: string | null;
  mtimeMs: number;
}

function maxBytesFor(kind: 'image' | 'file'): number {
  return kind === 'image' ? CHAT_ATTACHMENT_LIMITS.maxImageBytes : CHAT_ATTACHMENT_LIMITS.maxFileBytes;
}

function readManifest(store: SessionStore, id: string): AttachmentManifest | null {
  let parsed: Partial<AttachmentManifest>;
  try {
    const { fd } = openStoreFile(store, store.meta, `${id}.json`, MAX_MANIFEST_BYTES);
    try {
      parsed = JSON.parse(readBounded(fd, MAX_MANIFEST_BYTES).toString('utf8')) as Partial<AttachmentManifest>;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  if (parsed?.id !== id || typeof parsed.name !== 'string'
    || (typeof parsed.mimeType !== 'string' && parsed.mimeType !== null)
    || (parsed.kind !== 'image' && parsed.kind !== 'file')
    || (parsed.uploadedBy !== null && typeof parsed.uploadedBy !== 'string')) return null;
  return parsed as AttachmentManifest;
}

function listStore(store: SessionStore): StoredAttachment[] {
  const attachments: StoredAttachment[] = [];
  let entries: string[];
  try {
    store.verify();
    entries = readdirSync(store.meta);
  } catch {
    return [];
  }
  for (const entry of entries) {
    const id = entry.endsWith('.json') ? entry.slice(0, -'.json'.length) : '';
    if (!ATTACHMENT_ID.test(id)) continue;
    const manifest = readManifest(store, id);
    if (!manifest) continue;
    try {
      const { fd, size, mtimeMs } = openStoreFile(store, store.blobs, id, maxBytesFor(manifest.kind));
      closeSync(fd);
      attachments.push({ id, name: manifest.name, mimeType: manifest.mimeType, size, kind: manifest.kind, uploadedBy: manifest.uploadedBy, mtimeMs });
    } catch {
      continue;
    }
  }
  return attachments.sort((a, b) => a.id.localeCompare(b.id));
}

/** A session's stored attachments (descriptor, uploader, age). */
export function listChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): StoredAttachment[] {
  const store = sessionStore(profile, sessionId, opts);
  return store ? listStore(store) : [];
}

/** The descriptor a client or the log is allowed to see. */
export function publicAttachment(attachment: ChatAttachment): ChatAttachment {
  return { id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size, kind: attachment.kind };
}

/** One attachment with its bytes, ready for a backend. */
export type LoadedAttachment = ChatAttachment & { data: Buffer };

/**
 * Resolves, authorizes and reads attachments for a turn, in request order.
 * `strict` (the send path) throws a user-safe error for any bad, missing,
 * or foreign id -- a send never silently drops a file. Non-strict (replay)
 * skips those. Sends call this under the store lock, together with the
 * prompt-log write, so a concurrent discard cannot delete what is logged.
 */
export function loadChatAttachments(
  profile: string,
  sessionId: string,
  ids: string[],
  principal: ChatAttachmentPrincipal,
  options: { strict: boolean; stateDir?: string }
): LoadedAttachment[] {
  const store = sessionStore(profile, sessionId, options);
  const byId = new Map((store ? listStore(store) : []).map((attachment) => [attachment.id, attachment]));
  const loaded: LoadedAttachment[] = [];
  for (const id of ids) {
    try {
      if (!isAttachmentId(id)) throw new ChatAttachmentError(`Attachment "${String(id).slice(0, 64)}" is not a valid attachment id.`, 'invalid');
      const stored = byId.get(id);
      if (!stored || !store) throw new ChatAttachmentError(`Attachment "${id}" is no longer available. It may have been removed or reclaimed.`, 'missing');
      if (!mayUseAttachment(principal, stored.uploadedBy)) {
        throw new ChatAttachmentError(principal.kind === 'credentialless'
          ? 'Attachments require a paired or owner session. Trusted-LAN access cannot use uploaded files.'
          : `Attachment "${id}" was uploaded by another principal.`, 'forbidden');
      }
      const { fd } = openStoreFile(store, store.blobs, id, maxBytesFor(stored.kind));
      let data: Buffer;
      try {
        data = readBounded(fd, maxBytesFor(stored.kind));
      } finally {
        closeSync(fd);
      }
      loaded.push({ ...publicAttachment(stored), size: data.byteLength, data });
    } catch (error) {
      if (options.strict) throw error instanceof ChatAttachmentError ? error : missing();
    }
  }
  return loaded;
}

/** The batch rule one message's attachments must obey (enforced at send). */
export function validateAttachmentBatch(attachments: Pick<ChatAttachment, 'size'>[]): void {
  if (attachments.length > CHAT_ATTACHMENT_LIMITS.maxPerMessage) {
    throw new ChatAttachmentError(`A message can carry at most ${CHAT_ATTACHMENT_LIMITS.maxPerMessage} attachments.`, 'invalid');
  }
  const total = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  if (total > CHAT_ATTACHMENT_LIMITS.maxMessageBytes) {
    throw new ChatAttachmentError(`Attachments exceed the ${CHAT_ATTACHMENT_LIMITS.maxMessageBytes} byte per-message limit.`, 'too_large');
  }
}

// --- Node-wide iteration -----------------------------------------------------

/** Every session store on this node, by decoded profile and session id.
 * Names that do not round-trip to the canonical encoding are skipped. */
function eachSessionStore(opts: { stateDir?: string } | undefined, visit: (profile: string, sessionId: string, store: SessionStore) => void): void {
  let root: string;
  let projects: string[];
  try {
    root = storeRoot(opts);
    verifiedDir(root, []);
    projects = readdirSync(root);
  } catch {
    return;
  }
  for (const project of projects) {
    if (!project.startsWith('project-')) continue;
    let profile: string;
    let sessions: string[];
    try {
      profile = decodeURIComponent(project.slice('project-'.length));
      if (`project-${encodeURIComponent(profile)}` !== project) continue;
      sessions = readdirSync(verifiedDir(root, [project]));
    } catch {
      continue;
    }
    for (const session of sessions) {
      try {
        const sessionId = decodeURIComponent(session.slice('session-'.length));
        if (!session.startsWith('session-') || `session-${encodeURIComponent(sessionId)}` !== session) continue;
        const store = sessionStore(profile, sessionId, opts);
        if (store) visit(profile, sessionId, store);
      } catch {
        continue;
      }
    }
  }
}

function storeBytes(store: SessionStore): number {
  return listStore(store).reduce((sum, attachment) => sum + attachment.size, 0);
}

/** Attachment bytes across every session on this node. Counts complete
 * attachments only; an orphaned blob is reclaimed by the sweep. */
// ponytail: a full verified scan per upload; keep a running total if stores grow large.
export function totalAttachmentBytes(opts?: { stateDir?: string }): number {
  let total = 0;
  eachSessionStore(opts, (_profile, _sessionId, store) => { total += storeBytes(store); });
  return total;
}

// --- Writes ------------------------------------------------------------------

/** A fresh private directory for one upload's temp file, inside the store. */
export function createUploadTempDir(opts?: { stateDir?: string }): string {
  return mkdtempSync(join(verifiedDir(storeRoot(opts, true), [UPLOADS_DIR], true), 'upload-'));
}

export interface StoreAttachmentInput {
  name: string;
  /** Client-claimed MIME type; display metadata for text files only. */
  mimeType: string | null;
  principal: ChatAttachmentPrincipal;
  /** A temp file (from createUploadTempDir) holding the streamed bytes. It
   * is moved into place or deleted; callers must not reuse it. */
  tempPath: string;
}

const UNSUPPORTED_FILE = 'Only images (PNG, JPEG, GIF, WebP) and UTF-8 text files can be attached.';

/**
 * Finalizes one upload: the kind comes from the bytes (an allow-listed
 * image signature, otherwise it must be valid UTF-8 text -- a file the
 * agents can receive as content, never as a path), the per-kind cap is
 * enforced, then the durable quotas are re-checked and the bytes committed
 * under the store lock. A failed manifest write removes the blob again.
 */
export async function finalizeChatAttachment(
  profile: string,
  sessionId: string,
  input: StoreAttachmentInput,
  opts?: { stateDir?: string }
): Promise<ChatAttachment> {
  const discardTemp = () => rmSync(input.tempPath, { force: true });
  let name: string;
  let uploadedBy: string | null;
  let bytes: Buffer;
  try {
    name = sanitizeAttachmentName(input.name);
    uploadedBy = uploaderId(input.principal);
    const fd = openSync(input.tempPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) throw new ChatAttachmentError('The uploaded file could not be stored.');
      bytes = readBounded(fd, CHAT_ATTACHMENT_LIMITS.maxFileBytes);
    } catch (error) {
      if (error instanceof ChatAttachmentError && error.code === 'missing') {
        throw new ChatAttachmentError(`Files are limited to ${CHAT_ATTACHMENT_LIMITS.maxFileBytes} bytes.`, 'too_large');
      }
      throw error;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    discardTemp();
    throw error instanceof ChatAttachmentError ? error : new ChatAttachmentError('The uploaded file could not be stored.');
  }
  const imageMime = sniffImageMime(bytes.subarray(0, 16));
  if (imageMime !== null && bytes.byteLength > CHAT_ATTACHMENT_LIMITS.maxImageBytes) {
    discardTemp();
    throw new ChatAttachmentError(`Images are limited to ${CHAT_ATTACHMENT_LIMITS.maxImageBytes} bytes.`, 'too_large');
  }
  if (imageMime === null) {
    // Text means valid UTF-8 without NUL bytes: binary formats are refused.
    let text = false;
    try {
      text = !new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0');
    } catch {
      text = false;
    }
    if (!text) {
      discardTemp();
      throw new ChatAttachmentError(UNSUPPORTED_FILE);
    }
  }
  const claimedMime = input.mimeType?.trim();
  const manifest: AttachmentManifest = {
    id: randomBytes(8).toString('hex'),
    name,
    mimeType: imageMime ?? (claimedMime && !claimedMime.startsWith('image/') ? claimedMime.slice(0, 255) : 'text/plain'),
    kind: imageMime !== null ? 'image' : 'file',
    uploadedBy
  };
  const size = bytes.byteLength;
  await withAttachmentStoreLock(() => {
    try {
      const store = sessionStore(profile, sessionId, opts, true)!;
      if (storeBytes(store) + size > CHAT_ATTACHMENT_LIMITS.maxSessionBytes) {
        throw new ChatAttachmentError(`This conversation's attachment storage is full (${CHAT_ATTACHMENT_LIMITS.maxSessionBytes} bytes). Send or discard pending files.`, 'quota');
      }
      if (totalAttachmentBytes(opts) + size > CHAT_ATTACHMENT_LIMITS.maxTotalBytes) {
        throw new ChatAttachmentError('This node\'s attachment storage is full. Reclaim chat storage and retry.', 'quota');
      }
      store.verify();
      renameSync(input.tempPath, join(store.blobs, manifest.id));
      const manifestTemp = join(store.meta, `${manifest.id}.json.tmp`);
      try {
        writeFileSync(manifestTemp, `${JSON.stringify(manifest)}\n`, { mode: 0o600, flag: 'wx' });
        store.verify();
        renameSync(manifestTemp, join(store.meta, `${manifest.id}.json`));
      } catch (error) {
        rmSync(manifestTemp, { force: true });
        removeStoreFile(store, store.blobs, manifest.id, CHAT_ATTACHMENT_LIMITS.maxFileBytes);
        throw error;
      }
    } catch (error) {
      discardTemp();
      throw error instanceof ChatAttachmentError ? error : new ChatAttachmentError('The uploaded file could not be stored.');
    }
  });
  return publicAttachment({ ...manifest, size });
}

/** Stores an in-memory payload (tests and small programmatic uploads). */
export async function storeChatAttachment(
  profile: string,
  sessionId: string,
  input: { name: string; mimeType: string | null; bytes: Uint8Array; principal?: ChatAttachmentPrincipal },
  opts?: { stateDir?: string }
): Promise<ChatAttachment> {
  const tempPath = join(createUploadTempDir(opts), 'payload');
  writeFileSync(tempPath, input.bytes, { mode: 0o600 });
  try {
    return await finalizeChatAttachment(profile, sessionId, { name: input.name, mimeType: input.mimeType, principal: input.principal ?? { kind: 'owner' }, tempPath }, opts);
  } finally {
    rmSync(dirname(tempPath), { recursive: true, force: true });
  }
}

/** Ids referenced by any logged prompt of the session. */
function referencedAttachmentIds(profile: string, sessionId: string, opts?: { stateDir?: string }): Set<string> {
  const logOpts = { stateDir: stateBase(opts ?? chatSessionStoreOptions), sessionId };
  return new Set(readLog(profile, logOpts).flatMap((event) =>
    event.type === 'user/message' ? (event.attachments ?? []).map((attachment) => attachment.id) : []));
}

/** Discards one unsent upload. Authorization, the reference check and the
 * unlink are one critical section under the store lock. */
export async function deleteChatAttachment(
  profile: string,
  sessionId: string,
  id: string,
  principal: ChatAttachmentPrincipal,
  opts?: { stateDir?: string }
): Promise<void> {
  if (!isAttachmentId(id)) throw new ChatAttachmentError('Invalid attachment id.', 'invalid');
  await withAttachmentStoreLock(() => {
    const store = sessionStore(profile, sessionId, opts);
    const existing = store ? listStore(store).find((attachment) => attachment.id === id) : undefined;
    if (!store || !existing) throw new ChatAttachmentError('Attachment not found.', 'missing');
    if (!mayUseAttachment(principal, existing.uploadedBy)) {
      throw new ChatAttachmentError('This attachment was uploaded by another principal.', 'forbidden');
    }
    if (referencedAttachmentIds(profile, sessionId, opts).has(id)) {
      throw new ChatAttachmentError('This attachment was already sent; it belongs to the conversation.', 'conflict');
    }
    removeStoreFile(store, store.blobs, id, maxBytesFor(existing.kind));
    removeStoreFile(store, store.meta, `${id}.json`, MAX_MANIFEST_BYTES);
  });
}

/** Removes every stored attachment of one session (archive reclaim). A
 * tampered directory chain is left alone rather than followed. */
export function removeChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): void {
  let dir: string;
  try {
    dir = verifiedDir(storeRoot(opts), sessionSegments(profile, sessionId));
  } catch {
    return;
  }
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Reclaims one session store: unreferenced uploads past the expiry age,
 * blobs without a manifest and manifest temp files (an interrupted
 * finalize; finalize holds the lock, so none is in progress here). Every
 * deletion goes through the verified open. Caller holds the store lock.
 */
function sweepStoreLocked(profile: string, sessionId: string, store: SessionStore, opts: { stateDir?: string } | undefined, now: number): void {
  const referenced = referencedAttachmentIds(profile, sessionId, opts);
  for (const attachment of listStore(store)) {
    if (referenced.has(attachment.id) || now - attachment.mtimeMs <= CHAT_ATTACHMENT_LIMITS.unsentExpiryMs) continue;
    try {
      removeStoreFile(store, store.blobs, attachment.id, maxBytesFor(attachment.kind));
      removeStoreFile(store, store.meta, `${attachment.id}.json`, MAX_MANIFEST_BYTES);
    } catch {
      // Tampered or already gone: never followed, retried next sweep.
    }
  }
  const ignore = () => undefined;
  try {
    store.verify();
    const manifests = new Set(readdirSync(store.meta));
    for (const entry of manifests) {
      if (entry.endsWith('.json.tmp') && ATTACHMENT_ID.test(entry.slice(0, -'.json.tmp'.length))) {
        try { removeStoreFile(store, store.meta, entry, MAX_MANIFEST_BYTES); } catch { ignore(); }
      }
    }
    for (const blob of readdirSync(store.blobs)) {
      if (ATTACHMENT_ID.test(blob) && !manifests.has(`${blob}.json`)) {
        try { removeStoreFile(store, store.blobs, blob, CHAT_ATTACHMENT_LIMITS.maxFileBytes); } catch { ignore(); }
      }
    }
  } catch {
    // A tampered chain is skipped, never followed.
  }
}

/** Expiry for one session (tests and the upload pre-check). */
export async function expireUnsentChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }, now = Date.now()): Promise<void> {
  await withAttachmentStoreLock(() => {
    const store = sessionStore(profile, sessionId, opts);
    if (store) sweepStoreLocked(profile, sessionId, store, opts, now);
  });
}

function sweepNodeLocked(opts: { stateDir?: string } | undefined, now: number): void {
  eachSessionStore(opts, (profile, sessionId, store) => sweepStoreLocked(profile, sessionId, store, opts, now));
}

/**
 * Startup reclamation after a crash: every session's expired drafts,
 * orphaned blobs and manifest temp files, plus every leftover upload temp
 * directory (no upload is in flight before the server listens). In-flight
 * byte reservations are in-memory only and start at zero with the process.
 */
export async function sweepChatAttachmentsAtStartup(opts?: { stateDir?: string }, now = Date.now()): Promise<void> {
  await withAttachmentStoreLock(() => {
    sweepNodeLocked(opts, now);
    try {
      rmSync(verifiedDir(storeRoot(opts), [UPLOADS_DIR]), { recursive: true, force: true });
    } catch {
      // No uploads directory (or a tampered one, left alone).
    }
  });
}

/**
 * The upload endpoint's pre-stream step, under the store lock: reclaim the
 * destination session, decide its capacity, and when the node quota is
 * full, reclaim expired drafts across every session before deciding -- an
 * abandoned draft elsewhere must not block this upload.
 */
export async function reclaimAndCheckUploadCapacity(profile: string, sessionId: string, opts?: { stateDir?: string }): Promise<void> {
  await withAttachmentStoreLock(() => {
    const now = Date.now();
    const store = sessionStore(profile, sessionId, opts);
    if (store) {
      sweepStoreLocked(profile, sessionId, store, opts, now);
      if (storeBytes(store) >= CHAT_ATTACHMENT_LIMITS.maxSessionBytes) {
        throw new ChatAttachmentError(`This conversation's attachment storage is full (${CHAT_ATTACHMENT_LIMITS.maxSessionBytes} bytes). Send or discard pending files.`, 'quota');
      }
    }
    if (totalAttachmentBytes(opts) >= CHAT_ATTACHMENT_LIMITS.maxTotalBytes) {
      sweepNodeLocked(opts, now);
      if (totalAttachmentBytes(opts) >= CHAT_ATTACHMENT_LIMITS.maxTotalBytes) {
        throw new ChatAttachmentError('This node\'s attachment storage is full. Reclaim chat storage and retry.', 'quota');
      }
    }
  });
}
