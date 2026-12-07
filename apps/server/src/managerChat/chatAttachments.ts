/**
 * Chat attachment storage (manager chat).
 *
 * Uploaded files live under the chat session's own storage directory -- the
 * same `project-<profile>/session-<sessionId>/` directory the event log and
 * archive patches use, on the node that runs the chat. They are reclaimed
 * with the session (archiveSession removes them alongside the worktree).
 *
 * Trust boundary: names and ids arrive over the network, so every path the
 * store produces is derived from a server-generated id plus a sanitized
 * name, and the final path is checked to stay inside the attachments
 * directory (defense in depth against traversal).
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import type { ChatAttachment } from '@git-agent-harness/contracts';
import { readLog } from './sessionLog.js';
import { chatSessionStoreOptions, stateBase } from './chatSessions.js';

/** Enforced limits, shared by the upload endpoint and the send boundary. */
export const CHAT_ATTACHMENT_LIMITS = {
  /** Maximum attachments one message may carry. */
  maxPerMessage: 20,
  /** Maximum size of a single uploaded file. */
  maxFileBytes: 10 * 1024 * 1024,
  /** Maximum combined size of one message's attachments. */
  maxMessageBytes: 50 * 1024 * 1024
} as const;

const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_NAME_CHARS = 255;

/** Validates a sender-provided file name and reduces it to a safe base
 * name. Throws a descriptive error for anything that could traverse the
 * store, carry control characters, or cannot be represented on disk. */
export function sanitizeAttachmentName(name: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('Attachment name is required.');
  }
  if (name.length > MAX_NAME_CHARS) {
    throw new Error(`Attachment name is longer than ${MAX_NAME_CHARS} characters.`);
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Attachment name contains control characters.');
  }
  // Backslash is a legal filename character on POSIX but a path separator
  // on Windows nodes; a chat fleet spans both, so reject it outright.
  if (name.includes('\\')) {
    throw new Error('Attachment name contains a backslash.');
  }
  const base = basename(name);
  if (base !== name || base === '.' || base === '..' || base.trim().length === 0) {
    throw new Error(`Attachment name "${name}" must be a plain file name without path components.`);
  }
  return base;
}

/** The attachments directory of one chat session's own storage. */
export function chatAttachmentsDir(profile: string, sessionId: string, opts?: { stateDir?: string }): string {
  if (!SESSION_ID.test(sessionId)) throw new Error('Invalid chat session identity');
  return join(stateBase(opts ?? chatSessionStoreOptions), `project-${encodeURIComponent(profile)}`, `session-${encodeURIComponent(sessionId)}`, 'attachments');
}

function attachmentManifestPath(dir: string, id: string): string {
  return join(dir, `${id}.json`);
}

function attachmentBytesPath(dir: string, attachment: Pick<ChatAttachment, 'id' | 'name'>): string {
  return join(dir, `${attachment.id}-${attachment.name}`);
}

/** An attachment whose bytes are addressable on this node: what backends
 * consume (the ACP image/resource blocks and the headless path note both
 * need the absolute path). */
export interface ManagerStoredAttachment extends ChatAttachment {
  /** Absolute path of the stored bytes on this node. */
  path: string;
}

/** Lists a session's stored attachments (manifest files only; a manifest
 * without bytes is skipped -- it cannot be delivered to a backend). */
export function listChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): ManagerStoredAttachment[] {
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  if (!existsSync(dir)) return [];
  const attachments: ManagerStoredAttachment[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, entry), 'utf8'));
    } catch {
      continue;
    }
    const candidate = parsed as Partial<ManagerStoredAttachment>;
    if (typeof candidate?.id !== 'string' || typeof candidate?.name !== 'string'
      || typeof candidate?.path !== 'string' || candidate.kind !== 'image' && candidate.kind !== 'file') {
      continue;
    }
    const id = candidate.id;
    const name = candidate.name;
    // The manifest's stored path must name the bytes file inside this
    // session's attachments directory; reject anything else.
    const expected = attachmentBytesPath(dir, { id, name });
    if (resolve(candidate.path) !== resolve(expected) || !existsSync(expected)) continue;
    attachments.push({
      id: candidate.id,
      name: candidate.name,
      mimeType: typeof candidate.mimeType === 'string' ? candidate.mimeType : null,
      size: typeof candidate.size === 'number' && Number.isSafeInteger(candidate.size) && candidate.size >= 0 ? candidate.size : 0,
      kind: candidate.kind,
      path: expected
    });
  }
  return attachments.sort((a, b) => a.id.localeCompare(b.id));
}

/** Stores uploaded bytes as a new attachment of one chat session. The file
 * name is validated and the stored file is named by the server-generated id
 * plus the sanitized name, so no client input reaches the path structure. */
export function storeChatAttachment(
  profile: string,
  sessionId: string,
  input: { name: string; mimeType: string | null; bytes: Uint8Array },
  opts?: { stateDir?: string }
): ManagerStoredAttachment {
  const name = sanitizeAttachmentName(input.name);
  const size = input.bytes.byteLength;
  if (size > CHAT_ATTACHMENT_LIMITS.maxFileBytes) {
    throw new Error(`Attachment "${name}" is larger than the ${CHAT_ATTACHMENT_LIMITS.maxFileBytes} byte per-file limit.`);
  }
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const id = randomBytes(8).toString('hex');
  const bytesPath = attachmentBytesPath(dir, { id, name });
  // Defense in depth: the id is server-generated and the name sanitized, but
  // the write still proves the final path sits inside the attachments dir.
  if (resolve(bytesPath) !== join(resolve(dir), `${id}-${name}`)) {
    throw new Error('Attachment path escapes the session storage.');
  }
  writeFileSync(bytesPath, input.bytes, { mode: 0o600 });
  const attachment: ManagerStoredAttachment = {
    id,
    name,
    mimeType: input.mimeType && input.mimeType.trim().length > 0 ? input.mimeType.trim().slice(0, 255) : null,
    size,
    kind: isImageMime(input.mimeType) ? 'image' : 'file',
    path: bytesPath
  };
  writeFileSync(attachmentManifestPath(dir, id), `${JSON.stringify(attachment)}\n`, { mode: 0o600 });
  return attachment;
}

/** Removes every stored attachment of one chat session (the reclaim path:
 * archiveSession calls this when the chat's storage is reclaimed). */
export function removeChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): void {
  const dir = chatAttachmentsDir(profile, sessionId, opts);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

function isImageMime(mimeType: string | null | undefined): boolean {
  return typeof mimeType === 'string' && mimeType.trim().toLowerCase().startsWith('image/');
}

/** Resolves the attachment ids a message references, in request order.
 * Throws a clear error naming the first missing id -- a send must never
 * silently drop an attachment the user believes was delivered. */
export function resolveChatAttachments(
  profile: string,
  sessionId: string,
  ids: string[],
  opts?: { stateDir?: string }
): ManagerStoredAttachment[] {
  const byId = new Map(listChatAttachments(profile, sessionId, opts).map((attachment) => [attachment.id, attachment]));
  const resolved: ManagerStoredAttachment[] = [];
  for (const id of ids) {
    const attachment = byId.get(id);
    if (!attachment) {
      throw new Error(`Attachment "${id}" is no longer available. It may have been removed when this chat's storage was reclaimed.`);
    }
    resolved.push(attachment);
  }
  return resolved;
}

/** The batch rule one message's attachments must obey: a bounded count and
 * a bounded combined size. Shared by the upload endpoint (against the
 * session's pending, not-yet-sent attachments plus the new file) and the
 * send boundary, so both enforce the same policy. */
export function validateAttachmentBatch(attachments: Pick<ChatAttachment, 'name' | 'size'>[]): void {
  if (attachments.length > CHAT_ATTACHMENT_LIMITS.maxPerMessage) {
    throw new Error(`A message can carry at most ${CHAT_ATTACHMENT_LIMITS.maxPerMessage} attachments.`);
  }
  const total = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  if (total > CHAT_ATTACHMENT_LIMITS.maxMessageBytes) {
    throw new Error(`Attachments exceed the ${CHAT_ATTACHMENT_LIMITS.maxMessageBytes} byte per-message limit.`);
  }
}

/** Stored attachments not yet referenced by any logged prompt -- the set a
 * new upload joins, so count and total limits apply per pending message
 * rather than across a session's whole history. */
export function pendingChatAttachments(profile: string, sessionId: string, opts?: { stateDir?: string }): ManagerStoredAttachment[] {
  const logOpts = { stateDir: stateBase(opts ?? chatSessionStoreOptions), sessionId };
  const referenced = new Set(
    readLog(profile, logOpts).flatMap((event) =>
      event.type === 'user/message' ? (event.attachments ?? []).map((attachment) => attachment.id) : []
    )
  );
  return listChatAttachments(profile, sessionId, opts).filter((attachment) => !referenced.has(attachment.id));
}
