/**
 * Message-text search over the stored chat history (the per-session event
 * logs in sessionLog.ts -- the only copy; nothing is duplicated here).
 *
 * The scan is a plain case-insensitive substring match (see the shared
 * matcher in packages/shared/src/chatSearch.ts for the Unicode policy) over
 * the folded transcript, restricted to the text the transcript actually
 * renders (`searchableMessageText`, plus the always-visible tool-card title).
 * That is the deliberate ceiling of this feature: no search index and no
 * search library -- at the capped query/result sizes below a scan is exact,
 * dependency-free, and fast enough, and an index would be a second copy of
 * the data to keep in sync.
 *
 * Cost controls, because a rare query otherwise reads the whole store on the
 * request's event loop. Note there is deliberately NO raw-text pre-filter:
 * JSON escaping, quotes and chunk boundaries make the raw bytes differ from
 * the decoded text, so a raw gate silently drops real matches. Instead:
 * - file reads take the request's AbortSignal and are checked after each
 *   awaited read;
 * - each log is parsed in slices bounded by ELAPSED TIME (not just line
 *   count), yielding to the event loop between slices, so even one huge log
 *   never stalls the server in a single piece;
 * - a single line larger than MAX_LINE_BYTES is skipped and reported in the
 *   response instead of being parsed in one piece;
 * - the match pass is likewise time-bounded and capped while collecting;
 * - the HTTP route rate-limits and aborts the scan when its own request
 *   closes. Independent clients never cancel each other.
 */

import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type {
  ChatSearchMatch,
  ChatSearchResponse,
  ChatSearchResult,
  ChatSessionEvent,
  ChatSessionSummary,
  ChatTranscriptTurn
} from '@git-agent-harness/contracts';
import { findTextMatches, searchableMessageText, snippetAround } from '@git-agent-harness/shared';
import { chatSessionStoreOptions, listSessions, stateBase, type ChatSessionStoreOptions } from './chatSessions.js';
import { chatLogPath, foldEvents, parseLogLine } from './sessionLog.js';

/** Query longer than this is rejected by the route (400), not scanned. */
export const MAX_CHAT_SEARCH_QUERY_LENGTH = 200;
/** Maximum chats returned in one search. */
export const MAX_CHAT_SEARCH_RESULTS = 25;
/** Maximum matching messages reported per chat (one hit per message). */
export const MAX_CHAT_SEARCH_MATCHES_PER_CHAT = 20;
/** A single log line larger than this is skipped and counted, not parsed. */
export const MAX_LOG_LINE_BYTES = 1_000_000;
/** Work slices yield to the event loop after this much elapsed time. */
const SLICE_BUDGET_MS = 8;
/** Also yield between sessions after this many logs. */
const YIELD_EVERY_SESSIONS = 4;

/** The rail's "Default conversation" has no index entry; its log is the
 * session-default file. Searched too, so legacy chats stay findable. */
const DEFAULT_SESSION_ID = 'default';

/** Thrown when the scan's AbortSignal fires; the route treats it as
 * "client went away", not as a server fault. */
export class ChatSearchAbortedError extends Error {
  constructor() {
    super('Chat search aborted');
    this.name = 'AbortError';
  }
}

export interface ChatSearchOptions {
  /** Restrict the scan to one project (profile). Absent = every project,
   * including projects whose only history is the default conversation. */
  profile?: string;
  /** Archived/settled chats are only searched when this is true. */
  includeArchived?: boolean;
  /** Override the state directory (tests). */
  stateDir?: string;
  /** Aborts the scan between work slices and after awaited reads. */
  signal?: AbortSignal;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ChatSearchAbortedError();
}

/** The text a transcript turn contributes to search: what the view renders. */
function turnSearchText(turn: ChatTranscriptTurn): string {
  // Tool cards always show their title (the summary only when expanded), so
  // the title is the searchable text; expanding happens on navigation.
  return turn.role === 'tool' && turn.tool ? (turn.tool.title ?? '') : searchableMessageText(turn.text);
}

/** Read one log's raw text (undefined when missing). The read itself is
 * abortable via the request signal. */
async function readLogText(path: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return await readFile(path, { encoding: 'utf8', signal });
  } catch (error) {
    if (signal?.aborted) throw new ChatSearchAbortedError();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Parse a log's raw text in time-bounded slices, yielding inside large logs.
 * Oversized single lines are skipped and counted. */
async function parseLogSliced(text: string, signal: AbortSignal | undefined): Promise<{ events: ChatSessionEvent[]; skippedLines: number }> {
  const events: ChatSessionEvent[] = [];
  let skippedLines = 0;
  const lines = text.split('\n');
  let sliceStart = Date.now();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > MAX_LOG_LINE_BYTES) {
      skippedLines += 1;
    } else {
      const event = parseLogLine(line);
      if (event) events.push(event);
    }
    // Bound each slice by elapsed time, not only by count.
    if ((i & 0xff) === 0xff) {
      throwIfAborted(signal);
      if (Date.now() - sliceStart >= SLICE_BUDGET_MS) {
        await yieldToEventLoop();
        sliceStart = Date.now();
      }
    }
  }
  throwIfAborted(signal);
  return { events, skippedLines };
}

/** Profiles to scan: the requested one, or every project-* dir in the state
 * base (enumerated directly, not via the session index, so projects whose
 * only history is the default conversation are included). */
function scanProfiles(storeOpts: ChatSessionStoreOptions | undefined, profile?: string): string[] {
  if (profile) return [profile];
  try {
    return readdirSync(stateBase(storeOpts))
      .filter((entry) => entry.startsWith('project-'))
      .map((entry) => decodeURIComponent(entry.slice('project-'.length)));
  } catch {
    return [];
  }
}

/** Indexed sessions of one profile. In scoped mode a corrupt index is a real
 * fault and throws (the route answers 502); in unscoped mode the project is
 * skipped, like the cross-project listing does. */
function sessionsOfProfile(profile: string, storeOpts: ChatSessionStoreOptions | undefined, strict: boolean): ChatSessionSummary[] {
  if (strict) return listSessions(profile, storeOpts);
  try {
    return listSessions(profile, storeOpts);
  } catch {
    return [];
  }
}

export async function searchChatMessages(query: string, opts: ChatSearchOptions = {}): Promise<ChatSearchResponse> {
  const needle = query.trim();
  const signal = opts.signal;
  // Logs and the session index share one state base (see stateBase), so the
  // shared store options resolve both -- including the test override.
  const storeOpts: ChatSessionStoreOptions | undefined = opts.stateDir
    ? { stateDir: opts.stateDir }
    : (chatSessionStoreOptions.stateDir ? { stateDir: chatSessionStoreOptions.stateDir } : undefined);

  // Candidates: indexed sessions (archived filtered unless asked) plus each
  // project's default conversation log, sorted by last activity.
  interface Candidate {
    profile: string;
    sessionId: string;
    lastActiveAt: number;
    summary: Pick<ChatSessionSummary, 'title' | 'branch' | 'outcome' | 'prNumber'> | null;
  }
  const candidates: Candidate[] = [];
  const strict = opts.profile !== undefined;
  for (const profile of scanProfiles(storeOpts, opts.profile)) {
    const sessions = sessionsOfProfile(profile, storeOpts, strict)
      .filter((session) => opts.includeArchived || session.outcome === 'live');
    for (const session of sessions) {
      candidates.push({ profile, sessionId: session.id, lastActiveAt: session.lastActiveAt, summary: session });
    }
    if (!sessions.some((session) => session.id === DEFAULT_SESSION_ID)) {
      candidates.push({ profile, sessionId: DEFAULT_SESSION_ID, lastActiveAt: 0, summary: null });
    }
  }
  candidates.sort((a, b) => b.lastActiveAt - a.lastActiveAt);

  const results: ChatSearchResult[] = [];
  let truncated = false;
  let skippedLines = 0;
  let sinceYield = 0;

  for (const candidate of candidates) {
    throwIfAborted(signal);
    if (results.length >= MAX_CHAT_SEARCH_RESULTS) {
      truncated = true; // candidates remained unscanned
      break;
    }
    const path = chatLogPath(candidate.profile, { ...storeOpts, sessionId: candidate.sessionId });
    const raw = await readLogText(path, signal);
    if (raw === undefined || raw === '') continue;

    const parsed = await parseLogSliced(raw, signal);
    skippedLines += parsed.skippedLines;
    if (parsed.events.length === 0) continue;
    // Use the same rewind-aware fold as the history response.
    const folded = foldEvents(parsed.events);
    const turns = folded.turns;
    // Parity with the repaired view: an open (interrupted) turn's saved
    // chunks render as a trailing assistant message once history repairs it.
    if (folded.streaming && folded.streaming.partialText) {
      turns.push({
        role: 'assistant',
        text: folded.streaming.partialText,
        timestamp: parsed.events.at(-1)?.timestamp ?? 0,
        seq: folded.cursor + 1,
        rowId: `seq:${folded.cursor + 1}`
      });
    }

    const matches: ChatSearchMatch[] = [];
    let sliceStart = Date.now();
    for (const [index, turn] of turns.entries()) {
      if (matches.length >= MAX_CHAT_SEARCH_MATCHES_PER_CHAT) break;
      if ((index & 0x7f) === 0x7f) {
        throwIfAborted(signal);
        if (Date.now() - sliceStart >= SLICE_BUDGET_MS) {
          await yieldToEventLoop();
          sliceStart = Date.now();
        }
      }
      const searchText = turnSearchText(turn);
      // One hit per message (the first), capped while collecting.
      const [hit] = findTextMatches(searchText, needle, 1);
      if (hit) {
        matches.push({
          rowId: turn.rowId ?? `seq:${turn.seq ?? index}`,
          index,
          snippet: snippetAround(searchText, hit.index, hit.text.length)
        });
      }
    }
    if (matches.length > 0) {
      results.push({
        profile: candidate.profile,
        sessionId: candidate.sessionId,
        title: candidate.summary?.title ?? null,
        branch: candidate.summary?.branch ?? '',
        outcome: candidate.summary?.outcome ?? 'live',
        ...(candidate.summary?.prNumber !== undefined ? { prNumber: candidate.summary.prNumber } : {}),
        matches
      });
    }
    if (++sinceYield >= YIELD_EVERY_SESSIONS) {
      sinceYield = 0;
      await yieldToEventLoop();
    }
  }

  return { query: needle, results, truncated, skippedLines };
}
