/**
 * Authenticated REST surface for chat attachment uploads (manager chat).
 *
 * One file per request: the bytes are the raw request body with
 * Content-Type: application/octet-stream (no multipart parsing, no new
 * dependency), the file name and session arrive as query parameters, and the
 * response is the stored ChatAttachment descriptor the client echoes back
 * in manager.chat.send. The mount in server.ts sits behind the global
 * /api auth middleware and its own rate limit; storage and validation live
 * in chatAttachments.ts.
 */

import express, { Router } from 'express';
import { getSession, chatSessionStoreOptions } from './chatSessions.js';
import {
  CHAT_ATTACHMENT_LIMITS,
  pendingChatAttachments,
  storeChatAttachment,
  validateAttachmentBatch
} from './chatAttachments.js';

const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;

export function createChatAttachmentRouter(deps: { defaultProfile: () => string } = { defaultProfile: () => 'gah' }): Router {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.post(
    '/',
    // A body at most one byte over the per-file limit reaches the handler,
    // which reports the policy error; anything larger is cut here.
    express.raw({ type: 'application/octet-stream', limit: CHAT_ATTACHMENT_LIMITS.maxFileBytes + 1 }),
    (req, res) => {
      const profile = typeof req.query.profile === 'string' && req.query.profile.length > 0 ? req.query.profile : deps.defaultProfile();
      const sessionId = req.query.sessionId;
      const name = req.query.name;
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
        return res.status(400).json({ error: 'invalid_session', message: 'A valid chat sessionId is required to attach files.' });
      }
      if (typeof name !== 'string') {
        return res.status(400).json({ error: 'invalid_name', message: 'A file name is required.' });
      }
      const mime = typeof req.query.mime === 'string' ? req.query.mime : null;
      if (!Buffer.isBuffer(req.body)) {
        return res.status(415).json({ error: 'unsupported_media_type', message: 'Upload the file bytes as the request body with Content-Type: application/octet-stream.' });
      }
      // 'default' is the profile's legacy single conversation: it has no
      // session index record. Every other id must name a live, local session
      // -- a remote-workspace chat runs its turns (and must store its
      // attachments) on another node, which this endpoint cannot serve.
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
      }
      try {
        const pending = pendingChatAttachments(profile, sessionId);
        validateAttachmentBatch([...pending, { name, size: req.body.byteLength }]);
        const attachment = storeChatAttachment(profile, sessionId, { name, mimeType: mime, bytes: req.body });
        return res.status(201).json(attachment);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return res.status(400).json({ error: 'attachment_rejected', message });
      }
    }
  );
  return router;
}
