/**
 * Message-text search over the stored chat history (the per-session event
 * logs in sessionLog.ts -- the only copy; nothing is duplicated here).
 *
 * The scan is a plain case-insensitive substring match over the folded
 * transcript (what the UI renders), with hard caps on query length, chats
 * returned, and matches per chat. That is the deliberate ceiling of this
 * feature: no search index and no search library -- at these caps a scan is
 * exact, dependency-free, and fast enough, and an index would be a second
 * copy of the data to keep in sync. If histories grow past the point where a
 * full scan is too slow, that is the moment to add an index, not before.
 *
 * The scan is async and yields to the event loop between sessions, so a large
 * history never blocks the server's other requests on one long read.
 */

import type {
  ChatSearchMatch,
  ChatSearchResponse,
  ChatSearchResult,
  ChatSessionSummary
} from '@git-agent-harness/contracts';
import { findTextMatches, snippetAround } from '@git-agent-harness/shared';
import { chatSessionStoreOptions, listAllChatSessions, listSessions, type ChatSessionStoreOptions } from './chatSessions.js';
import { foldEvents, readLogAsync } from './sessionLog.js';

/** Query longer than this is rejected by the route (400), not scanned. */
export const MAX_CHAT_SEARCH_QUERY_LENGTH = 200;
/** Maximum chats returned in one search. */
export const MAX_CHAT_SEARCH_RESULTS = 25;
/** Maximum message hits reported per chat. */
export const MAX_CHAT_SEARCH_MATCHES_PER_CHAT = 20;
/** Yield to the event loop after this many session logs. */
const YIELD_EVERY_SESSIONS = 4;

/** The rail's "Default conversation" has no index entry; its log is the
 * session-default file. Searched too, so legacy chats stay findable. */
const DEFAULT_SESSION_ID = 'default';

export interface ChatSearchOptions {
  /** Restrict the scan to one project (profile). Absent = every project. */
  profile?: string;
  /** Archived/settled chats are only searched when this is true. */
  includeArchived?: boolean;
  /** Override the state directory (tests). */
  stateDir?: string;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function searchChatMessages(query: string, opts: ChatSearchOptions = {}): Promise<ChatSearchResponse> {
  const needle = query.trim();
  // Logs and the session index share one state base (see stateBase), so the
  // shared store options resolve both -- including the test override.
  const storeOpts: ChatSessionStoreOptions | undefined = opts.stateDir
    ? { stateDir: opts.stateDir }
    : (chatSessionStoreOptions.stateDir ? { stateDir: chatSessionStoreOptions.stateDir } : undefined);

  const groups = opts.profile
    ? [{ profile: opts.profile, sessions: listSessions(opts.profile, storeOpts) }]
    : listAllChatSessions(storeOpts);
  const sessions = groups
    .flatMap((group) => group.sessions)
    .filter((session) => opts.includeArchived || session.outcome === 'live')
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt);

  const results: ChatSearchResult[] = [];
  let truncated = false;
  let sinceYield = 0;
  const scanned = new Set<string>();

  const scanSession = async (profile: string, sessionId: string, summary: Pick<ChatSessionSummary, 'title' | 'branch' | 'outcome' | 'prNumber'> | null) => {
    const key = `${profile}#${sessionId}`;
    if (scanned.has(key)) return;
    scanned.add(key);
    const events = await readLogAsync(profile, { ...storeOpts, sessionId });
    const { turns } = foldEvents(events);
    const matches: ChatSearchMatch[] = [];
    for (const [index, turn] of turns.entries()) {
      for (const hit of findTextMatches(turn.text, needle)) {
        if (matches.length >= MAX_CHAT_SEARCH_MATCHES_PER_CHAT) break;
        matches.push({
          index,
          role: turn.role,
          snippet: snippetAround(turn.text, hit.index, hit.text.length),
          match: hit.text
        });
      }
      if (matches.length >= MAX_CHAT_SEARCH_MATCHES_PER_CHAT) break;
    }
    if (matches.length > 0) {
      results.push({
        profile,
        sessionId,
        title: summary?.title ?? null,
        branch: summary?.branch ?? '',
        outcome: summary?.outcome ?? 'live',
        ...(summary?.prNumber !== undefined ? { prNumber: summary.prNumber } : {}),
        matches
      });
    }
  };

  for (const session of sessions) {
    if (results.length >= MAX_CHAT_SEARCH_RESULTS) { truncated = true; break; }
    await scanSession(session.profile, session.id, session);
    if (++sinceYield >= YIELD_EVERY_SESSIONS) {
      sinceYield = 0;
      await yieldToEventLoop();
    }
  }
  // The default (index-less) conversation of each scanned project.
  for (const profile of groups.map((group) => group.profile)) {
    if (results.length >= MAX_CHAT_SEARCH_RESULTS) { truncated = true; break; }
    await scanSession(profile, DEFAULT_SESSION_ID, null);
    if (++sinceYield >= YIELD_EVERY_SESSIONS) {
      sinceYield = 0;
      await yieldToEventLoop();
    }
  }

  return { query: needle, results, truncated };
}
