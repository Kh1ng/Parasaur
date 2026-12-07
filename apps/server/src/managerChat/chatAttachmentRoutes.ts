/**
 * Authenticated REST surface for chat attachments (manager chat).
 *
 * One file per request: the bytes are the raw `application/octet-stream`
 * request body (no multipart parsing, no new dependency), the file name and
 * session arrive as query parameters, and the response is the stored public
 * descriptor (never a node-local path) the client echoes back in
 * manager.chat.send. server.ts mounts chatAttachmentRateLimit() on this
 * path before the global /api auth middleware, and this router after it.
 *
 * Order of checks: destination first (node role, profile, session, name),
 * then the body is streamed to a temporary file under a byte cut-off and a
 * deadline, with a node-wide in-flight budget, and only then finalized
 * into the session's store after the per-kind and storage quotas pass.
 * Unsent attachments are discarded through DELETE (composer chip removal,
 * conversation switch) and by age-based expiry at upload time.
 */

import express, { type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { createWriteStream, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { CHAT_ATTACHMENT_BACKENDS, chatAttachmentsUnsupportedMessage } from '@git-agent-harness/contracts';
import { getSession, chatSessionStoreOptions, CHAT_SESSION_ID } from './chatSessions.js';
import {
  ChatAttachmentError,
  CHAT_ATTACHMENT_LIMITS,
  createUploadTempDir,
  deleteChatAttachment,
  finalizeChatAttachment,
  reclaimAndCheckUploadCapacity,
  sanitizeAttachmentName,
  type ChatAttachmentPrincipal
} from './chatAttachments.js';

/** The attachment principal a REST request acts as (auth middleware's
 * `authPrincipal`): the owner, or a paired device -- a GitLab identity
 * authenticates as its mapped paired controller. Null = unauthenticated. */
export function attachmentPrincipal(authenticated: { kind?: string; id?: unknown } | undefined): ChatAttachmentPrincipal | null {
  if (authenticated?.kind === 'owner') return { kind: 'owner' };
  if (authenticated?.kind === 'device' && typeof authenticated.id === 'string' && authenticated.id.length > 0) {
    return { kind: 'device', id: authenticated.id };
  }
  return null;
}

/** Node-wide in-flight upload budget (bytes being streamed right now). */
const inFlight = { bytes: 0 };

interface ChatAttachmentRouterDeps {
  defaultProfile: () => string;
  /** Workers refuse manager chat; uploads match that policy explicitly. */
  nodeRole: 'central' | 'worker';
  /** Resolves a profile against the configured profiles (404 otherwise). */
  profileExists: (profile: string) => Promise<boolean>;
  /** The backend serving a profile's default conversation. */
  defaultBackend: (profile: string) => string;
}

/** The attachment routes' rate limiter, per client. server.ts mounts it on
 * the attachment path ahead of the global /api auth middleware, so every
 * attachment request (POST and DELETE) is limited before auth runs. */
export function chatAttachmentRateLimit(limit = 120): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many attachment uploads. Retry in a minute.' }
  });
}

/** Streams the request body to a file, enforcing the byte cut-off and the
 * deadline. Destroys the request on violation -- nothing past the limit is
 * buffered, and a stalled uploader cannot hold a slot. */
async function streamBodyToFile(req: express.Request, path: string, maxBytes: number, deadlineMs: number): Promise<void> {
  let received = 0;
  const target = createWriteStream(path, { mode: 0o600 });
  const timer = setTimeout(() => {
    req.destroy(new Error('upload deadline'));
  }, deadlineMs);
  timer.unref?.();
  try {
    await pipeline(req, async function* countAndWrite(chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        received += chunk.byteLength;
        if (received > maxBytes) {
          throw new ChatAttachmentError('The uploaded file exceeds the per-file size limit.', 'too_large');
        }
        yield chunk;
      }
    }, target);
  } catch (error) {
    if (error instanceof ChatAttachmentError) throw error;
    if (req.destroyed) throw new ChatAttachmentError('The upload did not finish in time.', 'invalid');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function createChatAttachmentRouter(deps: ChatAttachmentRouterDeps): express.Router {
  const router = express.Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  const respondWithAttachmentError = (res: express.Response, error: unknown): void => {
    if (error instanceof ChatAttachmentError) {
      const status = error.code === 'too_large' || error.code === 'quota' ? 413
        : error.code === 'missing' ? 404
          : error.code === 'forbidden' ? 403
          : error.code === 'conflict' ? 409
            : 400;
      res.status(status).json({ error: 'attachment_rejected', message: error.message });
      return;
    }
    // Unexpected filesystem failures stay generic: no node-local paths or
    // raw error text reach the client.
    // No raw error text: it could carry a node-local path.
    console.error('[managerChat] attachment upload failed:', error instanceof Error ? error.name : 'unknown error');
    res.status(500).json({ error: 'attachment_failed', message: 'The attachment could not be stored. Try again.' });
  };

  router.post('/', async (req, res) => {
    if (deps.nodeRole === 'worker') {
      return res.status(409).json({ error: 'worker_role', message: 'Attachments are only available on the central node, like manager chat.' });
    }
    const profile = typeof req.query.profile === 'string' && req.query.profile.length > 0 ? req.query.profile : deps.defaultProfile();
    const sessionId = req.query.sessionId;
    const name = req.query.name;
    const mime = typeof req.query.mime === 'string' ? req.query.mime : null;
    if (typeof sessionId !== 'string' || !CHAT_SESSION_ID.test(sessionId)) {
      return res.status(400).json({ error: 'invalid_session', message: 'A valid chat sessionId is required to attach files.' });
    }
    if (typeof name !== 'string') {
      return res.status(400).json({ error: 'invalid_name', message: 'A file name is required.' });
    }
    if (!req.is('application/octet-stream')) {
      return res.status(415).json({ error: 'unsupported_media_type', message: 'Upload the file bytes as the request body with Content-Type: application/octet-stream.' });
    }
    const principal = attachmentPrincipal(res.locals.authPrincipal);
    if (!principal) {
      return res.status(401).json({ error: 'unauthorized', message: 'Attachments require an authenticated owner or paired-device session.' });
    }

    // Destination first: profile, session, and name are all validated
    // before a single byte of the body is read.
    try {
      if (!(await deps.profileExists(profile))) {
        return res.status(404).json({ error: 'unknown_profile', message: `Profile '${profile.slice(0, 128)}' is not configured on this node.` });
      }
      sanitizeAttachmentName(name);
      let backend = deps.defaultBackend(profile);
      // 'default' is the profile's legacy single conversation: it has no
      // session index record but the same profile check applies. Every
      // other id must name a live, local session -- a remote-workspace
      // chat runs its turns (and must store its attachments) on another
      // node, which this endpoint cannot serve.
      if (sessionId !== 'default') {
        const session = getSession(profile, sessionId, chatSessionStoreOptions);
        if (!session) {
          return res.status(404).json({ error: 'unknown_session', message: `No chat session '${sessionId}' for profile '${profile}'.` });
        }
        if (session.archivedAt !== null) {
          return res.status(409).json({ error: 'archived_session', message: `Chat session '${sessionId}' is archived; restore it before attaching files.` });
        }
        if (session.remoteWorkspace) {
          return res.status(400).json({ error: 'remote_workspace', message: 'Attachments are not available for chats that run on another node.' });
        }
        backend = session.backend;
      }
      if (!CHAT_ATTACHMENT_BACKENDS.includes(backend)) {
        return res.status(409).json({ error: 'attachments_unsupported', message: chatAttachmentsUnsupportedMessage(backend) });
      }
      // Reclaim, then decide capacity -- atomically under the store lock.
      // Reclamation runs before the quota checks so a full store can never
      // block its own cleanup, and the checks serialize with concurrent
      // finalizes (which re-check at commit time).
      await reclaimAndCheckUploadCapacity(profile, sessionId);
    } catch (error) {
      return respondWithAttachmentError(res, error);
    }

    if (inFlight.bytes >= CHAT_ATTACHMENT_LIMITS.maxInFlightBytes) {
      return res.status(503).json({ error: 'upload_budget', message: 'Too many uploads are in flight. Retry in a moment.' });
    }
    inFlight.bytes += CHAT_ATTACHMENT_LIMITS.maxFileBytes;
    // The reservation is released on every path out of the block below,
    // including a failed temp-directory creation.
    try {
      const dir = createUploadTempDir();
      try {
        await streamBodyToFile(req, join(dir, 'payload'), CHAT_ATTACHMENT_LIMITS.maxFileBytes, CHAT_ATTACHMENT_LIMITS.uploadDeadlineMs);
        // The public descriptor only: no node-local path reaches the client.
        res.status(201).json(await finalizeChatAttachment(profile, sessionId, { name, mimeType: mime, principal, tempPath: join(dir, 'payload') }));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch (error) {
      return respondWithAttachmentError(res, error);
    } finally {
      inFlight.bytes -= CHAT_ATTACHMENT_LIMITS.maxFileBytes;
    }
  });

  router.delete('/:id', async (req, res) => {
    if (deps.nodeRole === 'worker') {
      return res.status(409).json({ error: 'worker_role', message: 'Attachments are only available on the central node, like manager chat.' });
    }
    const profile = typeof req.query.profile === 'string' && req.query.profile.length > 0 ? req.query.profile : deps.defaultProfile();
    const sessionId = req.query.sessionId;
    if (typeof sessionId !== 'string' || !CHAT_SESSION_ID.test(sessionId)) {
      return res.status(400).json({ error: 'invalid_session', message: 'A valid chat sessionId is required.' });
    }
    const principal = attachmentPrincipal(res.locals.authPrincipal);
    if (!principal) {
      return res.status(401).json({ error: 'unauthorized', message: 'Attachments require an authenticated owner or paired-device session.' });
    }
    try {
      // The same access rule as send, checked inside the store lock.
      await deleteChatAttachment(profile, sessionId, String(req.params.id), principal);
      res.json({ deleted: true });
    } catch (error) {
      return respondWithAttachmentError(res, error);
    }
  });

  return router;
}
