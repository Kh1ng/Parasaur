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
 * is derived solely from that validated id, and the blob must be a regular
 * file with no symlink. Sizes come from the file itself, never the
 * manifest. A principal binding (`uploadedBy`) lets the access policy
 * refuse attachment use across principals.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { open, readFile, writeFile, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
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
  const base = basename(name);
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
 * are read; the bytes path is derived from that id; a blob that is missing,
 * a symlink, or not a regular file is skipped. The size comes from the
 * file itself. */
function listStoredAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): StoredAttachment[] {
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  const meta = metaDir(dir);
  if (!existsSync(meta)) return [];
  const attachments: StoredAttachment[] = [];
  for (const entry of readdirSync(meta)) {
    if (!MANIFEST_FILE.test(entry)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(meta, entry), 'utf8'));
    } catch {
      continue;
    }
    const id = entry.slice(0, -'.json'.length);
    const candidate = parsed as Partial<AttachmentManifest>;
    if (!ATTACHMENT_ID.test(id) || candidate?.id !== id
      || typeof candidate?.name !== 'string' || typeof candidate?.mimeType !== 'string' && candidate?.mimeType !== null
      || candidate.kind !== 'image' && candidate.kind !== 'file'
      || candidate.uploadedBy !== null && typeof candidate.uploadedBy !== 'string') {
      continue;
    }
    const bytesPath = blobPath(dir, id);
    let info;
    try {
      info = lstatSync(bytesPath);
    } catch {
      continue;
    }
    // Symlinks never deliver attachment content, even if they point back
    // into the store; a blob must be a regular file the server wrote.
    if (info.isSymbolicLink() || !info.isFile()) continue;
    attachments.push({
      id,
      name: candidate.name,
      mimeType: candidate.mimeType,
      size: info.size,
      kind: candidate.kind,
      path: bytesPath,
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
 * Best-effort: unreadable entries are skipped, never fatal. */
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
      const blobs = join(base, project, session, 'attachments', 'blobs');
      if (!existsSync(blobs)) continue;
      try {
        for (const blob of readdirSync(blobs)) {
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
 * signature, enforces the per-kind and storage quotas, then moves the
 * payload under its server-generated id and writes the manifest. The blob
 * lands before its manifest and both moves are atomic, so a crash never
 * leaves a manifest naming missing bytes. */
export async function finalizeChatAttachment(
  profile: string,
  sessionId: string,
  input: StoreAttachmentInput,
  opts?: { stateDir?: string }
): Promise<ManagerAttachment> {
  const name = sanitizeAttachmentName(input.name);
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  for (const created of [blobsDir(dir), metaDir(dir)]) {
    mkdirSync(created, { recursive: true, mode: 0o700 });
    chmodSync(created, 0o700);
  }

  let size: number;
  let imageMime: string | null;
  try {
    const handle = await open(input.tempPath, 'r');
    try {
      const magic = new Uint8Array(16);
      const { bytesRead } = await handle.read(magic, 0, 16, 0);
      imageMime = sniffImageMime(magic.subarray(0, bytesRead));
      size = (await handle.stat()).size;
    } finally {
      await handle.close();
    }
  } catch (error) {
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
  // Atomic moves: bytes first, manifest last -- the manifest is the record
  // of a complete attachment, and both halves of the store stay consistent
  // through a crash because each rename is atomic.
  renameSync(input.tempPath, bytesPath);
  const manifestTemp = `${manifestPath(dir, id)}.tmp`;
  await writeFile(manifestTemp, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
  renameSync(manifestTemp, manifestPath(dir, id));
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

/** Deletes one stored attachment. Sent attachments (referenced by a logged
 * prompt) belong to the conversation and are refused; unsent ones are the
 * composer's pending files and are removed on chip discard. */
export async function deleteChatAttachment(
  profile: string,
  sessionId: string,
  id: string,
  opts?: { stateDir?: string }
): Promise<void> {
  if (!isAttachmentId(id)) throw new ChatAttachmentError('Invalid attachment id.', 'invalid');
  const existing = listChatAttachments(profile, sessionId, opts).find((attachment) => attachment.id === id);
  if (!existing) throw new ChatAttachmentError('Attachment not found.', 'missing');
  const referenced = referencedAttachmentIds(profile, sessionId, opts);
  if (referenced.has(id)) throw new ChatAttachmentError('This attachment was already sent; it belongs to the conversation.', 'conflict');
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  await unlink(blobPath(dir, id)).catch(() => undefined);
  await unlink(manifestPath(dir, id)).catch(() => undefined);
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

/** Reclaims unreferenced uploads older than the expiry age: an abandoned
 * draft's files must not occupy the session's quota forever. Returns the
 * number of attachments removed. Runs at upload time -- no scheduler. */
export async function expireUnsentChatAttachments(
  profile: string,
  sessionId: string,
  opts?: { stateDir?: string },
  now = Date.now()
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
    await unlink(attachment.path).catch(() => undefined);
    await unlink(manifestPath(dir, attachment.id)).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

/** Reads stored attachment bytes (image encoding for ACP blocks). */
export async function readAttachmentBytes(attachment: ManagerAttachment): Promise<Buffer> {
  const info = lstatSync(attachment.path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ChatAttachmentError('The attachment is no longer readable.', 'missing');
  }
  return readFile(attachment.path);
}
