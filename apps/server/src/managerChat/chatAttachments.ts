/**
 * Chat attachment storage (manager chat).
 *
 * Uploaded files live under the chat session's own storage directory -- the
 * same `project-<profile>/session-<sessionId>/` directory the event log and
 * archive patches use, on the node that runs the chat. They are reclaimed
 * with the session (archiveSession removes them alongside the worktree) and
 * unsent uploads expire by age.
 *
 * Trust boundary: bytes and metadata live in separate namespaces
 * (`blobs/<id>` for the payload, `meta/<id>.json` for the descriptor), so an
 * uploaded file can never be mistaken for metadata. Everything on disk is
 * named by a server-generated id (16 hex chars); the display name is kept
 * inside the manifest and never reaches a path. Descriptors are read back
 * only from manifest files whose name matches the id shape, the bytes path
 * is derived solely from that validated id, and every open verifies the
 * whole store path: no component from the state base down may be a symlink,
 * files are opened no-follow, and type + size are read from the opened
 * handle. Sizes come from the file itself, never the manifest. A principal
 * binding (`uploadedBy`) lets the access policy refuse attachment use
 * across principals.
 *
 * Store lock: quota decisions, finalization, deletion and expiry run under
 * one in-process lock (`withAttachmentStoreLock`), so concurrent uploads
 * cannot overshoot a quota, and a discard or expiry cannot race the logging
 * of a prompt that references the same file. The send path takes the same
 * lock around the prompt-log write.
 */

import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { ChatAttachment } from '@git-agent-harness/contracts';
import { readLog } from './sessionLog.js';
import { chatSessionStoreOptions, CHAT_SESSION_ID, stateBase } from './chatSessions.js';
import type { ManagerAttachment } from './registry.js';

/** Enforced limits, shared by the upload endpoint and the send boundary. */
export const CHAT_ATTACHMENT_LIMITS = {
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
} as const;

const ATTACHMENT_ID = /^[0-9a-f]{16}$/;
const MANIFEST_FILE = /^[0-9a-f]{16}\.json$/;
const MAX_NAME_BYTES = 255;

/** A user-safe attachment error: the message is safe to return to a client
 * (stable, no node-local paths). Anything else is an internal failure the
 * route maps to a generic message. */
export class ChatAttachmentError extends Error {
  constructor(
    message: string,
    /** HTTP shape the route maps this to: 400 (invalid), 413 (too large /
     * quota), 404 (missing) or 409 (conflict). */
    readonly code: 'invalid' | 'too_large' | 'quota' | 'missing' | 'conflict' = 'invalid'
  ) {
    super(message);
  }
}

/** Server-generated attachment ids: the only client-accepted id shape. */
export function isAttachmentId(id: string): boolean {
  return ATTACHMENT_ID.test(id);
}

/** The store's single in-process lock: quota decisions, finalization,
 * deletion, expiry and the send path's prompt-log write serialize here,
 * so none of them can interleave on the same files. Re-entrant use is a
 * programming error -- internal helpers below assume the caller holds it. */
const storeLock: { tail: Promise<unknown> } = { tail: Promise.resolve() };

export async function withAttachmentStoreLock<T>(action: () => T | Promise<T>): Promise<T> {
  const run = storeLock.tail.then(action);
  storeLock.tail = run.then(() => undefined, () => undefined);
  return run;
}

/** Validates a sender-provided file name and reduces it to a safe base
 * name. Throws a user-safe error for anything that could traverse the
 * store, hijack rendering, or cannot be represented on disk. */
export function sanitizeAttachmentName(name: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new ChatAttachmentError('Attachment name is required.');
  }
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) {
    throw new ChatAttachmentError(`Attachment name is longer than ${MAX_NAME_BYTES} bytes.`);
  }
  // Control characters (C0+C1), format characters (bidi overrides,
  // joiners) and the Unicode line/paragraph separators.
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) {
    throw new ChatAttachmentError('Attachment name contains control or invisible characters.');
  }
  // Backslash is a legal filename character on POSIX but a path separator
  // on Windows nodes; a chat fleet spans both, so reject it outright.
  if (name.includes('\\')) {
    throw new ChatAttachmentError('Attachment name contains a backslash.');
  }
  const base = name.split('/').pop() ?? name;
  if (base !== name || base === '.' || base === '..' || base.trim().length === 0) {
    throw new ChatAttachmentError(`Attachment name "${name.slice(0, 120)}" must be a plain file name without path components.`);
  }
  return base;
}

/** The attachments directory of one chat session's own storage. */
export function chatAttachmentsDir(profile: string, sessionId: string, opts?: { stateDir?: string }): string {
  if (!CHAT_SESSION_ID.test(sessionId)) throw new ChatAttachmentError('Invalid chat session identity.');
  return join(stateBase(opts ?? chatSessionStoreOptions), `project-${encodeURIComponent(profile)}`, `session-${encodeURIComponent(sessionId)}`, 'attachments');
}

function blobsDir(dir: string): string {
  return join(dir, 'blobs');
}

function metaDir(dir: string): string {
  return join(dir, 'meta');
}

function blobPath(dir: string, id: string): string {
  return join(blobsDir(dir), id);
}

function manifestPath(dir: string, id: string): string {
  return join(metaDir(dir), `${id}.json`);
}

/** Verifies the complete store-side path: no component from the state base
 * down to `path` may be a symlink, and every component must exist. A
 * tampered or partially missing store reads as a missing attachment, never
 * as an excuse to follow a link outside it. */
function assertVerifiedStorePath(base: string, path: string): void {
  const rel = relative(base, path);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ChatAttachmentError('The attachment store path is invalid.', 'invalid');
  }
  let current = base;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    let info;
    try {
      info = lstatSync(current);
    } catch {
      throw new ChatAttachmentError('The attachment is no longer available. It may have been removed or reclaimed.', 'missing');
    }
    if (info.isSymbolicLink()) {
      throw new ChatAttachmentError('The attachment is no longer available. It may have been removed or reclaimed.', 'missing');
    }
  }
}

/** Opens a stored file for reading after verifying the whole store path,
 * without following a symlinked leaf. The caller must close the handle. */
function openVerifiedStoreFile(base: string, path: string): number {
  assertVerifiedStorePath(base, path);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new ChatAttachmentError('The attachment is no longer available. It may have been removed or reclaimed.', 'missing');
  }
  const info = fstatSync(fd);
  if (!info.isFile()) {
    closeSync(fd);
    throw new ChatAttachmentError('The attachment is no longer readable.', 'missing');
  }
  return fd;
}

/** Allowed image types, decided from the bytes' magic signature -- never
 * the client's MIME claim. Returns the canonical MIME type, or null when
 * the bytes are not one of the allowed image formats. */
export function sniffImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  const startsWith = (...signature: number[]): boolean =>
    signature.every((byte, index) => bytes[index] === byte);
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (startsWith(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (startsWith(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  // RIFF....WEBP
  if (startsWith(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

/** The manifest written for one stored attachment. Display metadata only:
 * never a path, never a size (both are derived from the validated id and
 * the blob itself on read). */
interface AttachmentManifest {
  id: string;
  name: string;
  mimeType: string | null;
  kind: 'image' | 'file';
  /** Uploading principal: null = owner, otherwise a device/GitLab id. */
  uploadedBy: string | null;
}

/** A stored attachment as the store sees it: the delivered descriptor plus
 * the principal that uploaded it. */
interface StoredAttachment extends ManagerAttachment {
  uploadedBy: string | null;
}

/** Lists a session's stored attachments. Only manifests named by a valid id
 * are read; the bytes path is derived from that id; the manifest and the
 * blob are both opened through the verified, no-follow path checks. The
 * size comes from the blob's own file handle. */
function listStoredAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): StoredAttachment[] {
  const base = stateBase(opts ?? chatSessionStoreOptions);
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  const meta = metaDir(dir);
  if (!existsSync(meta)) return [];
  const attachments: StoredAttachment[] = [];
  for (const entry of readdirSync(meta)) {
    if (!MANIFEST_FILE.test(entry)) continue;
    const id = entry.slice(0, -'.json'.length);
    if (!ATTACHMENT_ID.test(id)) continue;
    // The manifest is read through the verified path: a symlinked
    // manifest (or a symlinked store component) is a missing attachment.
    let parsed: unknown;
    try {
      const fd = openVerifiedStoreFile(base, join(meta, entry));
      try {
        parsed = JSON.parse(readFileSync(fd, 'utf8'));
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error instanceof ChatAttachmentError) continue;
      continue;
    }
    const candidate = parsed as Partial<AttachmentManifest>;
    if (candidate?.id !== id
      || typeof candidate?.name !== 'string' || typeof candidate?.mimeType !== 'string' && candidate?.mimeType !== null
      || candidate.kind !== 'image' && candidate.kind !== 'file'
      || candidate.uploadedBy !== null && typeof candidate.uploadedBy !== 'string') {
      continue;
    }
    // The blob is validated on its own opened handle: a missing file, a
    // symlink, or anything but a regular file skips the attachment.
    let size = -1;
    try {
      const fd = openVerifiedStoreFile(base, blobPath(dir, id));
      try {
        size = fstatSync(fd).size;
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    if (size < 0) continue;
    attachments.push({
      id,
      name: candidate.name,
      mimeType: candidate.mimeType,
      size,
      kind: candidate.kind,
      path: blobPath(dir, id),
      uploadedBy: candidate.uploadedBy
    });
  }
  return attachments.sort((a, b) => a.id.localeCompare(b.id));
}

/** The attachments a session can deliver, without the store's private
 * principal binding. */
export function listChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): ManagerAttachment[] {
  return listStoredAttachments(profile, sessionId, opts).map(({ uploadedBy: _uploadedBy, ...attachment }) => attachment);
}

/** Strips the node-local storage path: the descriptor a client or the log
 * is allowed to see. */
export function publicAttachment(attachment: ManagerAttachment): ChatAttachment {
  return { id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size, kind: attachment.kind };
}

/** Resolves the attachment ids a message references, in request order.
 * Ids are shape-validated first; a missing id throws a user-safe error
 * naming it -- a send must never silently drop an attachment. */
export function resolveChatAttachments(
  profile: string,
  sessionId: string,
  ids: string[],
  opts?: { stateDir?: string }
): ManagerAttachment[] {
  const byId = new Map(listChatAttachments(profile, sessionId, opts).map((attachment) => [attachment.id, attachment]));
  const resolved: ManagerAttachment[] = [];
  for (const id of ids) {
    if (!isAttachmentId(id)) {
      throw new ChatAttachmentError(`Attachment "${id.slice(0, 64)}" is not a valid attachment id.`, 'invalid');
    }
    const attachment = byId.get(id);
    if (!attachment) {
      throw new ChatAttachmentError(`Attachment "${id}" is no longer available. It may have been removed or reclaimed.`, 'missing');
    }
    resolved.push(attachment);
  }
  return resolved;
}

/** Which of the given ids still have readable bytes, for history rendering:
 * a reclaimed attachment is shown as unavailable, not silently present. */
export function chatAttachmentAvailability(profile: string, sessionId: string, ids: string[], opts?: { stateDir?: string }): Map<string, boolean> {
  const present = new Set(listChatAttachments(profile, sessionId, opts).map((attachment) => attachment.id));
  return new Map(ids.map((id) => [id, present.has(id)]));
}

/** The batch rule one message's attachments must obey: a bounded count and
 * a bounded combined size. Enforced at the send boundary. */
export function validateAttachmentBatch(attachments: Pick<ChatAttachment, 'size'>[]): void {
  if (attachments.length > CHAT_ATTACHMENT_LIMITS.maxPerMessage) {
    throw new ChatAttachmentError(`A message can carry at most ${CHAT_ATTACHMENT_LIMITS.maxPerMessage} attachments.`, 'invalid');
  }
  const total = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  if (total > CHAT_ATTACHMENT_LIMITS.maxMessageBytes) {
    throw new ChatAttachmentError(`Attachments exceed the ${CHAT_ATTACHMENT_LIMITS.maxMessageBytes} byte per-message limit.`, 'too_large');
  }
}

/** Attachment bytes already stored under a session, for quota checks. */
export function sessionAttachmentBytes(profile: string, sessionId: string, opts?: { stateDir?: string }): number {
  return listChatAttachments(profile, sessionId, opts).reduce((sum, attachment) => sum + attachment.size, 0);
}

/** Attachment bytes across every session on this node (the overall quota).
 * Counts only complete attachments -- a blob without a manifest is an
 * interrupted write, reclaimed by expiry, never billed to the node quota
 * while invisible to its session. Best-effort: unreadable entries are
 * skipped, never fatal. */
export function totalAttachmentBytes(opts?: { stateDir?: string }): number {
  const base = stateBase(opts ?? chatSessionStoreOptions);
  let total = 0;
  let projects: string[] = [];
  try {
    projects = readdirSync(base);
  } catch {
    return 0;
  }
  for (const project of projects) {
    let sessions: string[] = [];
    try {
      sessions = readdirSync(join(base, project));
    } catch {
      continue;
    }
    for (const session of sessions) {
      const attachments = join(base, project, session, 'attachments');
      const blobs = blobsDir(attachments);
      const meta = metaDir(attachments);
      if (!existsSync(blobs)) continue;
      try {
        for (const blob of readdirSync(blobs)) {
          if (!ATTACHMENT_ID.test(blob)) continue;
          if (!existsSync(join(meta, `${blob}.json`))) continue;
          try {
            total += statSync(join(blobs, blob)).size;
          } catch {
            // A concurrent delete loses its bytes; the next upload recounts.
          }
        }
      } catch {
        continue;
      }
    }
  }
  return total;
}

/** The uploading principal recorded on stored attachments, for the access
 * policy. Only ids that exist are mapped. */
export function attachmentOwners(profile: string, sessionId: string, opts?: { stateDir?: string }): Map<string, string | null> {
  return new Map(listStoredAttachments(profile, sessionId, opts).map((attachment) => [attachment.id, attachment.uploadedBy]));
}

export interface StoreAttachmentInput {
  name: string;
  /** Client-claimed MIME type; only used for non-image display metadata. */
  mimeType: string | null;
  /** Uploading principal: null = owner, otherwise a device/GitLab id. */
  uploadedBy?: string | null;
  /** A temp file holding the streamed bytes. It is moved into place (or
   * deleted on failure); callers must not reuse it. */
  tempPath: string;
}

/** Finalizes one upload: sniffs the image kind from the bytes' magic
 * signature, enforces the per-kind limits, then commits under the store
 * lock -- the durable quotas are re-checked against live totals before
 * the bytes move, so concurrent uploads cannot overshoot either quota.
 * The blob lands before its manifest; a failed manifest write removes the
 * blob again, so no orphan can hold node bytes without a session-visible
 * record. */
export async function finalizeChatAttachment(
  profile: string,
  sessionId: string,
  input: StoreAttachmentInput,
  opts?: { stateDir?: string }
): Promise<ManagerAttachment> {
  const name = sanitizeAttachmentName(input.name);
  const base = stateBase(opts ?? chatSessionStoreOptions);
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  for (const created of [blobsDir(dir), metaDir(dir)]) {
    mkdirSync(created, { recursive: true, mode: 0o700 });
    chmodSync(created, 0o700);
  }

  let size: number;
  let imageMime: string | null;
  try {
    const fd = openSync(input.tempPath, constants.O_RDONLY);
    try {
      const magic = new Uint8Array(16);
      const bytesRead = readSync(fd, magic, 0, magic.length, 0);
      imageMime = sniffImageMime(magic.subarray(0, bytesRead));
      size = fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  } catch {
    await unlink(input.tempPath).catch(() => undefined);
    throw new ChatAttachmentError('The uploaded file could not be stored.', 'invalid');
  }
  if (imageMime !== null && size > CHAT_ATTACHMENT_LIMITS.maxImageBytes) {
    await unlink(input.tempPath).catch(() => undefined);
    throw new ChatAttachmentError(`Images are limited to ${CHAT_ATTACHMENT_LIMITS.maxImageBytes} bytes; "${name}" is ${size}.`, 'too_large');
  }
  if (size > CHAT_ATTACHMENT_LIMITS.maxFileBytes) {
    await unlink(input.tempPath).catch(() => undefined);
    throw new ChatAttachmentError(`Files are limited to ${CHAT_ATTACHMENT_LIMITS.maxFileBytes} bytes; "${name}" is ${size}.`, 'too_large');
  }

  const id = randomBytes(8).toString('hex');
  const manifest: AttachmentManifest = {
    id,
    name,
    mimeType: imageMime ?? (input.mimeType && input.mimeType.trim().length > 0 ? input.mimeType.trim().slice(0, 255) : null),
    kind: imageMime !== null ? 'image' : 'file',
    uploadedBy: input.uploadedBy ?? null
  };
  const bytesPath = blobPath(dir, id);
  await withAttachmentStoreLock(async () => {
    // The authoritative quota check: the pre-check before streaming is
    // advisory, this one runs under the lock at commit time, so two
    // concurrent uploads can never both squeeze past a limit.
    if (sessionAttachmentBytes(profile, sessionId, opts) + size > CHAT_ATTACHMENT_LIMITS.maxSessionBytes) {
      await unlink(input.tempPath).catch(() => undefined);
      throw new ChatAttachmentError(`This conversation's attachment storage is full (${CHAT_ATTACHMENT_LIMITS.maxSessionBytes} bytes). Send or discard pending files.`, 'quota');
    }
    if (totalAttachmentBytes(opts) + size > CHAT_ATTACHMENT_LIMITS.maxTotalBytes) {
      await unlink(input.tempPath).catch(() => undefined);
      throw new ChatAttachmentError('This node\'s attachment storage is full. Reclaim chat storage and retry.', 'quota');
    }
    renameSync(input.tempPath, bytesPath);
    const manifestTemp = `${manifestPath(dir, id)}.tmp`;
    try {
      writeFileSync(manifestTemp, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
      renameSync(manifestTemp, manifestPath(dir, id));
    } catch (error) {
      // A blob without a manifest is invisible to its session; remove it
      // again so the node quota never bills an unusable file.
      unlinkSync(bytesPath);
      throw error;
    }
  });
  return { ...publicAttachment({ ...manifest, size, path: bytesPath }), path: bytesPath };
}

/** Stores an in-memory payload (tests and small programmatic uploads). */
export async function storeChatAttachment(
  profile: string,
  sessionId: string,
  input: { name: string; mimeType: string | null; bytes: Uint8Array; uploadedBy?: string | null },
  opts?: { stateDir?: string }
): Promise<ManagerAttachment> {
  const tempPath = join(mkdtempSync(join(tmpdir(), 'gah-attachment-')), 'payload');
  await writeFile(tempPath, input.bytes, { mode: 0o600 });
  return finalizeChatAttachment(profile, sessionId, { name: input.name, mimeType: input.mimeType, uploadedBy: input.uploadedBy, tempPath }, opts);
}

/** Deletes one stored attachment under the store lock: the reference check
 * and the unlink are one critical section, so a prompt being logged (the
 * send path holds the same lock) can never land between them. Sent
 * attachments belong to the conversation and are refused; unsent ones are
 * the composer's pending files and are removed on chip discard. */
export async function deleteChatAttachment(
  profile: string,
  sessionId: string,
  id: string,
  opts?: { stateDir?: string }
): Promise<void> {
  if (!isAttachmentId(id)) throw new ChatAttachmentError('Invalid attachment id.', 'invalid');
  await withAttachmentStoreLock(async () => {
    const existing = listChatAttachments(profile, sessionId, opts).find((attachment) => attachment.id === id);
    if (!existing) throw new ChatAttachmentError('Attachment not found.', 'missing');
    const referenced = referencedAttachmentIds(profile, sessionId, opts);
    if (referenced.has(id)) throw new ChatAttachmentError('This attachment was already sent; it belongs to the conversation.', 'conflict');
    const dir = chatAttachmentsDir(profile, sessionId, opts);
    // The unlink targets are derived from the validated id and the store
    // layout; a tampered store (symlinked component) refuses the delete.
    assertVerifiedStorePath(stateBase(opts ?? chatSessionStoreOptions), blobPath(dir, id));
    unlinkSync(blobPath(dir, id));
    unlinkSync(manifestPath(dir, id));
  });
}

/** Ids referenced by any logged prompt of the session. */
function referencedAttachmentIds(profile: string, sessionId: string, opts?: { stateDir?: string }): Set<string> {
  const logOpts = { stateDir: stateBase(opts ?? chatSessionStoreOptions), sessionId };
  return new Set(
    readLog(profile, logOpts).flatMap((event) =>
      event.type === 'user/message' ? (event.attachments ?? []).map((attachment) => attachment.id) : []
    )
  );
}

/** Removes every stored attachment of one chat session (the reclaim path:
 * archiveSession calls this when the chat's storage is reclaimed). */
export function removeChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): void {
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

/** Reclaims unreferenced uploads older than the expiry age, plus blobs left
 * orphaned by an interrupted finalize (no manifest): an abandoned draft's
 * files must not occupy the session's quota forever, and an unusable blob
 * must not occupy the node's. Returns the number of attachments removed.
 * Runs at upload time -- before the quota checks, so reclamation is never
 * blocked by a full store. Callers hold the store lock (the exported
 * wrapper takes it). */
async function expireUnsentLocked(
  profile: string,
  sessionId: string,
  opts: { stateDir?: string } | undefined,
  now: number
): Promise<number> {
  const referenced = referencedAttachmentIds(profile, sessionId, opts);
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  let removed = 0;
  for (const attachment of listChatAttachments(profile, sessionId, opts)) {
    if (referenced.has(attachment.id)) continue;
    let mtime: number;
    try {
      mtime = statSync(attachment.path).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtime <= CHAT_ATTACHMENT_LIMITS.unsentExpiryMs) continue;
    unlinkSync(attachment.path);
    unlinkSync(manifestPath(dir, attachment.id));
    removed += 1;
  }
  // Interrupted finalizes: a valid blob with no manifest is not an
  // attachment, just bytes holding the node quota. Reclaim it regardless
  // of age.
  const blobs = blobsDir(dir);
  const meta = metaDir(dir);
  if (existsSync(blobs)) {
    for (const blob of readdirSync(blobs)) {
      if (!ATTACHMENT_ID.test(blob)) continue;
      if (existsSync(join(meta, `${blob}.json`))) continue;
      try {
        unlinkSync(join(blobs, blob));
        removed += 1;
      } catch {
        // Already gone.
      }
    }
  }
  return removed;
}

/** Age-based reclamation of unsent uploads. Takes the store lock so the
 * reference snapshot and the unlinks are one critical section. */
export async function expireUnsentChatAttachments(
  profile: string,
  sessionId: string,
  opts?: { stateDir?: string },
  now = Date.now()
): Promise<number> {
  return withAttachmentStoreLock(() => expireUnsentLocked(profile, sessionId, opts, now));
}

/** The upload endpoint's pre-stream step: reclaim, then decide capacity,
 * atomically under the store lock. Reclamation runs FIRST -- a full store
 * can never block its own cleanup -- and the quota checks serialize with
 * concurrent finalizes, which re-check at commit time. */
export async function reclaimAndCheckUploadCapacity(profile: string, sessionId: string, opts?: { stateDir?: string }): Promise<void> {
  await withAttachmentStoreLock(async () => {
    await expireUnsentLocked(profile, sessionId, opts, Date.now());
    if (sessionAttachmentBytes(profile, sessionId, opts) >= CHAT_ATTACHMENT_LIMITS.maxSessionBytes) {
      throw new ChatAttachmentError(`This conversation's attachment storage is full (${CHAT_ATTACHMENT_LIMITS.maxSessionBytes} bytes). Send or discard pending files.`, 'quota');
    }
    if (totalAttachmentBytes(opts) >= CHAT_ATTACHMENT_LIMITS.maxTotalBytes) {
      throw new ChatAttachmentError('This node\'s attachment storage is full. Reclaim chat storage and retry.', 'quota');
    }
  });
}

/** Reads stored attachment bytes (image encoding for ACP blocks, staging
 * copies for headless backends). The whole store path is verified and the
 * file opened no-follow: a tampered store reads as a missing attachment,
 * and filesystem failures never leak a node-local path. */
export async function readAttachmentBytes(attachment: { path: string }, opts?: { stateDir?: string }): Promise<Buffer> {
  const base = stateBase(opts ?? chatSessionStoreOptions);
  const fd = openVerifiedStoreFile(base, attachment.path);
  try {
    return readFileSync(fd);
  } catch (error) {
    if (error instanceof ChatAttachmentError) throw error;
    throw new ChatAttachmentError('The attachment is no longer readable.', 'missing');
  } finally {
    closeSync(fd);
  }
}

/** Copies stored attachment bytes to a staging destination (headless
 * backends: the bytes must live inside the conversation cwd for the
 * backend's own read path). The source is verified through the store's
 * no-follow open, so a replaced or symlinked blob is refused rather than
 * copied. The destination is written with a private mode. */
export async function copyVerifiedAttachment(source: string, destination: string, opts?: { stateDir?: string }): Promise<void> {
  const base = stateBase(opts ?? chatSessionStoreOptions);
  const fd = openVerifiedStoreFile(base, source);
  let bytes: Buffer;
  try {
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  await writeFile(destination, bytes, { mode: 0o600 });
}
