import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatSearchResponse, ChatSessionEvent, ChatSessionSummary, NodeRoleStatus } from '@git-agent-harness/contracts';
import { resetCachedCoordinatorIdentity } from '../coordinatorIdentity.js';
import { createServer } from '../server.js';
import { setChatSessionStoreOptions } from './chatSessions.js';
import { appendEvents, foldSession } from './sessionLog.js';
import {
  ChatSearchAbortedError,
  MAX_CHAT_SEARCH_MATCHES_PER_CHAT,
  MAX_CHAT_SEARCH_QUERY_LENGTH,
  MAX_CHAT_SEARCH_RESULTS,
  MAX_LOG_LINE_BYTES,
  searchChatMessages
} from './chatSearch.js';

const NOW = 1_800_000_000_000;

function sessionSummary(profile: string, id: string, lastActiveAt: number, outcome: ChatSessionSummary['outcome'] = 'live'): ChatSessionSummary {
  const archived = outcome !== 'live';
  return {
    id,
    profile,
    worktreePath: null,
    branch: `gah/chat/x-${id}`,
    backend: 'codex',
    model: null,
    reasoningEffort: null,
    title: `${profile} ${id}`,
    createdAt: lastActiveAt - 1_000,
    lastActiveAt,
    archivedAt: archived ? lastActiveAt : null,
    outcome,
    settledAt: outcome === 'settled' ? lastActiveAt : null,
    settledReason: outcome === 'settled' ? 'merged' : null
  };
}

/** Seed one conversation: index entry (optional, merged into the project's
 * index) + its event log (or raw log text). */
function seedChat(stateDir: string, profile: string, sessionId: string | null, summary: ChatSessionSummary | null, events: ChatSessionEvent[] | string): void {
  if (summary) {
    const profileDir = join(stateDir, `project-${encodeURIComponent(profile)}`);
    mkdirSync(profileDir, { recursive: true });
    const indexPath = join(profileDir, 'sessions.json');
    let existing: ChatSessionSummary[] = [];
    try {
      existing = (JSON.parse(readFileSync(indexPath, 'utf8')) as { sessions: ChatSessionSummary[] }).sessions;
    } catch { /* first seed for this project */ }
    const merged = [...existing.filter((s) => s.id !== summary.id), summary];
    writeFileSync(indexPath, JSON.stringify({ sessions: merged }));
  }
  const opts = { stateDir, ...(sessionId ? { sessionId } : {}) };
  if (typeof events === 'string') {
    const dir = join(stateDir, `project-${encodeURIComponent(profile)}`, `session-${encodeURIComponent(sessionId ?? 'default')}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.jsonl'), events);
  } else {
    appendEvents(profile, events, opts);
  }
}

/** A plain prompt/reply conversation. */
function promptReply(messages: { role: 'user' | 'assistant'; text: string }[]): ChatSessionEvent[] {
  const events: ChatSessionEvent[] = [];
  let seq = 0;
  let turn = 0;
  for (const message of messages) {
    turn += 1;
    events.push({ type: 'turn/start', seq: ++seq, turn, timestamp: NOW + seq });
    if (message.role === 'user') {
      events.push({ type: 'user/message', seq: ++seq, turn, text: message.text, source: 'prompt', timestamp: NOW + seq });
    } else {
      events.push({ type: 'assistant/message', seq: ++seq, turn, text: message.text, backend: 'codex', model: null, usage: null, timestamp: NOW + seq });
    }
    events.push({ type: 'turn/end', seq: ++seq, turn, reason: { kind: 'complete' }, timestamp: NOW + seq });
  }
  return events;
}

async function withStateDir(fn: (stateDir: string) => Promise<void> | void): Promise<void> {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-chat-search-'));
  try {
    await fn(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

test('search hides rewound messages until the rewind is undone', () => withStateDir(async (stateDir) => {
  const events = promptReply([
    { role: 'user', text: 'visible needle' },
    { role: 'user', text: 'hidden needle' }
  ]);
  events.push({ type: 'session/rewind', seq: 7, turn: 0, fromTurn: 2, timestamp: NOW + 7 });
  seedChat(stateDir, 'alpha', null, null, events);

  const search = () => searchChatMessages('needle', { stateDir, profile: 'alpha' });
  assert.deepEqual((await search()).results[0].matches.map(match => match.rowId), ['seq:2']);
  appendEvents('alpha', [{ type: 'session/rewind-undone', seq: 8, turn: 0, timestamp: NOW + 8 }], { stateDir });
  assert.deepEqual((await search()).results[0].matches.map(match => match.rowId), ['seq:2', 'seq:5']);
}));

/** Rich log without compaction: prompt, assistant, tool call pending then
 * completed (same row), tool result, permission exchange, harness error,
 * a cancelled turn with saved chunks, and an interrupted open turn. */
function richEvents(): ChatSessionEvent[] {
  const events: ChatSessionEvent[] = [];
  let seq = 0;
  let turn = 0;
  const push = (event: ChatSessionEvent) => { seq = Math.max(seq, event.seq); events.push(event); };
  const startTurn = () => { turn += 1; push({ type: 'turn/start', seq: ++seq, turn, timestamp: NOW + seq }); };
  const endTurn = (reason: { kind: 'complete' } | { kind: 'cancelled' }) =>
    push({ type: 'turn/end', seq: ++seq, turn, reason, timestamp: NOW + seq });

  startTurn();
  push({ type: 'user/message', seq: ++seq, turn, text: 'rotate the deploy key please', source: 'prompt', timestamp: NOW + seq });
  push({ type: 'assistant/chunk', seq: ++seq, turn, text: 'I will rotate ', timestamp: NOW + seq });
  push({ type: 'assistant/chunk', seq: ++seq, turn, text: 'the deploy key now.', timestamp: NOW + seq });
  push({ type: 'tool/call', seq: ++seq, turn, toolCallId: 'call-1', name: 'bash', title: 'Run gah rotate-key for deploy key', kind: 'execute', status: 'pending', locations: ['/repo'], summary: null, timestamp: NOW + seq });
  push({ type: 'tool/call', seq: ++seq, turn, toolCallId: 'call-1', name: 'bash', title: 'Run gah rotate-key for deploy key', kind: 'execute', status: 'completed', locations: ['/repo'], summary: 'deploy key rotated', timestamp: NOW + seq });
  push({ type: 'tool/result', seq: ++seq, turn, name: 'bash', text: 'deploy key rotated', timestamp: NOW + seq });
  push({ type: 'permission/request', seq: ++seq, turn, permissionId: 'perm-1', title: 'Rotate the deploy key?', options: [{ optionId: 'yes', name: 'Yes', kind: 'allow' }], locations: [], timestamp: NOW + seq });
  push({ type: 'permission/decision', seq: ++seq, turn, permissionId: 'perm-1', optionId: 'yes', timestamp: NOW + seq });
  push({ type: 'assistant/message', seq: ++seq, turn, text: 'Done: the deploy key was rotated.', backend: 'codex', model: null, usage: null, timestamp: NOW + seq });
  endTurn({ kind: 'complete' });

  startTurn();
  push({ type: 'user/message', seq: ++seq, turn, text: 'now break it on purpose', source: 'prompt', timestamp: NOW + seq });
  push({ type: 'assistant/chunk', seq: ++seq, turn, text: 'partial deploy key answer before cancel', timestamp: NOW + seq });
  endTurn({ kind: 'cancelled' });

  startTurn();
  push({ type: 'user/message', seq: ++seq, turn, text: 'one more deploy key test', source: 'prompt', timestamp: NOW + seq });
  push({ type: 'assistant/chunk', seq: ++seq, turn, text: 'interrupted mid-answer about the deploy key', timestamp: NOW + seq });
  push({ type: 'harness/error', seq: ++seq, turn, text: 'backend died', timestamp: NOW + seq });
  // open turn: no turn/end -- the crash-repair projection
  return events;
}

test('every hit matches the real transcript view (rowId + index) across tool, permission, cancelled and interrupted rows', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), richEvents());
  const response = await searchChatMessages('deploy key', { stateDir, profile: 'alpha' });
  assert.equal(response.results.length, 1);
  const result = response.results[0];
  assert.ok(result.matches.length >= 6, `expected hits in prompt/assistant/tool/system rows, got ${result.matches.length}`);

  const view = foldSession('alpha', { stateDir, sessionId: 's1' });
  for (const match of result.matches) {
    const viewTurn = view.turns[match.index];
    assert.ok(viewTurn, `match index ${match.index} exists in the view`);
    assert.equal(viewTurn.rowId, match.rowId, `rowId parity at index ${match.index}`);
    assert.ok(match.snippet.toLowerCase().includes('deploy key'), `snippet carries the hit: ${match.snippet}`);
  }
  // The tool row keeps one stable identity across its pending->completed update.
  const toolHit = result.matches.find((m) => view.turns[m.index]?.role === 'tool');
  assert.ok(toolHit, 'tool row is searchable by its title');
  assert.equal(toolHit.rowId, 'tool:call-1');
  // The interrupted turn's saved chunks are searchable (repaired view shows
  // them as a trailing assistant message).
  assert.ok(result.matches.some((m) => view.turns[m.index]?.text.includes('interrupted mid-answer')), 'interrupted chunks found');
  // The cancelled partial and the [cancelled] marker are distinct rows.
  const cancelledRows = view.turns.filter((t) => t.text.includes('before cancel') || t.text === '[cancelled]');
  assert.equal(cancelledRows.length, 2);
  assert.notEqual(cancelledRows[0].rowId, cancelledRows[1].rowId, 'partial and marker have distinct rowIds');
}));

test('parity also holds after compaction (post-compaction rows only)', () => withStateDir(async (stateDir) => {
  const events = richEvents();
  // Append a compaction that closes the earlier turns.
  let seq = events.at(-1)!.seq;
  const turn = 99;
  events.push({ type: 'turn/start', seq: ++seq, turn, timestamp: NOW + seq });
  events.push({ type: 'compaction/start', seq: ++seq, turn, timestamp: NOW + seq });
  events.push({ type: 'compaction/summary', seq: ++seq, turn, summary: 'earlier deploy key discussion', timestamp: NOW + seq });
  events.push({ type: 'compaction/end', seq: ++seq, turn, timestamp: NOW + seq });
  events.push({ type: 'assistant/message', seq: ++seq, turn, text: 'Compacted. Next deploy key step?', backend: 'codex', model: null, usage: null, timestamp: NOW + seq });
  events.push({ type: 'turn/end', seq: ++seq, turn, reason: { kind: 'complete' }, timestamp: NOW + seq });
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), events);

  const response = await searchChatMessages('deploy key', { stateDir, profile: 'alpha' });
  const view = foldSession('alpha', { stateDir, sessionId: 's1' });
  assert.ok(response.results[0].matches.length >= 2, 'compaction summary + post-compaction reply');
  for (const match of response.results[0].matches) {
    assert.equal(view.turns[match.index]?.rowId, match.rowId, `rowId parity after compaction at ${match.index}`);
  }
  // Pre-compaction text is not in the view and must not be searched.
  assert.ok(!response.results[0].matches.some((m) => view.turns[m.index]?.text.includes('rotate the deploy key please')));
}));

test('no raw-text pre-filter: quoted, JSON-escaped and chunk-spanning needles all hit', () => withStateDir(async (stateDir) => {
  // Quoted needle: the raw JSONL stores \"needle\" with backslashes.
  seedChat(stateDir, 'alpha', 'q1', sessionSummary('alpha', 'q1', NOW), promptReply([
    { role: 'user', text: 'she said "needle" out loud' }
  ]));
  // JSON unicode escape: the raw log line contains a literal \u2603 escape.
  const escapedLine = [
    JSON.stringify({ type: 'turn/start', seq: 1, turn: 1, timestamp: NOW }),
    '{"type":"user/message","seq":2,"turn":1,"text":"snowman \\u2603 in the report","source":"prompt","timestamp":' + (NOW + 1) + '}',
    JSON.stringify({ type: 'turn/end', seq: 3, turn: 1, reason: { kind: 'complete' }, timestamp: NOW + 2 })
  ].join('\n') + '\n';
  seedChat(stateDir, 'alpha', 'esc1', sessionSummary('alpha', 'esc1', NOW), escapedLine);
  // Phrase spanning two saved chunks of an interrupted turn: the chunks are
  // the only copy of that text the transcript renders (repaired view).
  seedChat(stateDir, 'alpha', 'chunks1', sessionSummary('alpha', 'chunks1', NOW), [
    { type: 'turn/start', seq: 1, turn: 1, timestamp: NOW },
    { type: 'user/message', seq: 2, turn: 1, text: 'start the armadillo', source: 'prompt', timestamp: NOW },
    { type: 'assistant/chunk', seq: 3, turn: 1, text: 'release plan', timestamp: NOW },
    { type: 'assistant/chunk', seq: 4, turn: 1, text: ' for the armadillo', timestamp: NOW },
    { type: 'harness/error', seq: 5, turn: 1, text: 'backend died', timestamp: NOW }
    // open turn: no assistant/message, no turn/end
  ]);

  // The quotes survive into the parsed text; the raw line stores them escaped.
  const quoted = await searchChatMessages('"needle"', { stateDir, profile: 'alpha' });
  assert.ok(quoted.results.some((r) => r.sessionId === 'q1'), 'quoted needle found');

  const snowman = await searchChatMessages('☃', { stateDir, profile: 'alpha' });
  assert.ok(snowman.results.some((r) => r.sessionId === 'esc1'), 'JSON-escaped unicode found');

  // The phrase spans two saved assistant chunks; only the folded text has it.
  const spanning = await searchChatMessages('plan for the armadillo', { stateDir, profile: 'alpha' });
  const chunksResult = spanning.results.find((r) => r.sessionId === 'chunks1');
  assert.ok(chunksResult, 'chunk-spanning phrase found');
  assert.ok(chunksResult.matches.length >= 1);
}));

test('search matches rendered markdown text, not source markup', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), promptReply([
    {
      role: 'user',
      text: 'see [the docs][d] and **bold** plain &amp; more\n\n[d]: https://example.test/hidden-destination "Docs"'
    }
  ]));
  // Reference-style link destination is not rendered -> not searchable.
  const dest = await searchChatMessages('hidden-destination', { stateDir, profile: 'alpha' });
  assert.deepEqual(dest.results, []);
  // HTML entity renders as '&', so 'amp' is not in the rendered text.
  const amp = await searchChatMessages('amp', { stateDir, profile: 'alpha' });
  assert.deepEqual(amp.results, []);
  // But the rendered '&' is.
  const ampEntity = await searchChatMessages('&', { stateDir, profile: 'alpha' });
  assert.equal(ampEntity.results.length, 1);
  // A phrase spanning inline emphasis markup is searchable.
  const phrase = await searchChatMessages('bold plain', { stateDir, profile: 'alpha' });
  assert.equal(phrase.results.length, 1);
  assert.ok(phrase.results[0].matches[0].snippet.includes('bold plain'));
  // The visible link label is searchable.
  const label = await searchChatMessages('the docs', { stateDir, profile: 'alpha' });
  assert.equal(label.results.length, 1);
}));

test('unicode: grapheme clusters and Hangul composition map back to whole source graphemes', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), promptReply([
    { role: 'user', text: 'multi-mark: a\u0301\u0323 and hangul 가 and İstanbul İİ fix the bug' }
  ]));
  const text = 'multi-mark: a\u0301\u0323 and hangul 가 and İstanbul İİ fix the bug';
  // Precomposed ạ matches the a+acute+dot cluster and returns the whole cluster.
  const cluster = await searchChatMessages('ạ', { stateDir, profile: 'alpha' });
  const clusterHit = cluster.results[0]?.matches[0];
  assert.ok(clusterHit, 'precomposed query matches multi-mark cluster');
  assert.ok(clusterHit.snippet.includes('a\u0301\u0323'), `snippet keeps the whole source cluster: ${clusterHit.snippet}`);
  // Decomposed Hangul jamo matches the composed syllable and vice versa.
  const hangul = await searchChatMessages('가', { stateDir, profile: 'alpha' });
  assert.ok(hangul.results[0]?.matches[0]?.snippet.includes('가'), 'composed query matches decomposed jamo');
  const hangulReverse = await searchChatMessages('가', { stateDir, profile: 'alpha' });
  assert.ok(hangulReverse.results[0]?.matches[0], 'decomposed query matches composed text');
  // Offsets still anchor in the original text.
  const bug = await searchChatMessages('bug', { stateDir, profile: 'alpha' });
  assert.ok(bug.results[0].matches[0].snippet.includes('fix the bug'));
  assert.equal(text.length > 0, true);
}));

test('search with no hits returns an empty result list', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), promptReply([{ role: 'user', text: 'hello there' }]));
  const response = await searchChatMessages('zebra', { stateDir, profile: 'alpha' });
  assert.deepEqual(response.results, []);
  assert.equal(response.truncated, false);
}));

test('archived chats are excluded unless asked for', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 'live1', sessionSummary('alpha', 'live1', NOW), promptReply([{ role: 'user', text: 'deploy checklist' }]));
  seedChat(stateDir, 'alpha', 'arch1', sessionSummary('alpha', 'arch1', NOW - 1_000, 'archived'), promptReply([{ role: 'user', text: 'deploy checklist from last week' }]));
  const liveOnly = await searchChatMessages('deploy', { stateDir, profile: 'alpha' });
  assert.deepEqual(liveOnly.results.map((r) => r.sessionId), ['live1']);
  const withArchived = await searchChatMessages('deploy', { stateDir, profile: 'alpha', includeArchived: true });
  assert.deepEqual(withArchived.results.map((r) => r.sessionId), ['live1', 'arch1']);
  assert.equal(withArchived.results[1].outcome, 'archived');
}));

test('the profile filter limits the scan to one project; unscoped search includes default-only projects', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 'a1', sessionSummary('alpha', 'a1', NOW), promptReply([{ role: 'user', text: 'shared keyword' }]));
  seedChat(stateDir, 'beta', 'b1', sessionSummary('beta', 'b1', NOW), promptReply([{ role: 'user', text: 'shared keyword' }]));
  seedChat(stateDir, 'gamma', null, null, promptReply([{ role: 'user', text: 'shared keyword in default chat' }]));

  const one = await searchChatMessages('shared', { stateDir, profile: 'beta' });
  assert.deepEqual(one.results.map((r) => r.profile), ['beta']);

  const all = await searchChatMessages('shared', { stateDir });
  assert.deepEqual(all.results.map((r) => r.profile).sort(), ['alpha', 'beta', 'gamma'], 'default-only projects are found without a profile filter');
  assert.equal(all.results.find((r) => r.profile === 'gamma')?.sessionId, 'default');
}));

test('the default (index-less) conversation is searchable in scoped mode too', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', null, null, promptReply([{ role: 'user', text: 'legacy default chat topic' }]));
  const response = await searchChatMessages('legacy', { stateDir, profile: 'alpha' });
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].sessionId, 'default');
}));

test('result and per-chat caps bound the scan', () => withStateDir(async (stateDir) => {
  for (let i = 0; i < MAX_CHAT_SEARCH_RESULTS + 2; i += 1) {
    seedChat(stateDir, 'alpha', `s${i}`, sessionSummary('alpha', `s${i}`, NOW - i), promptReply([{ role: 'user', text: `capped keyword number ${i}` }]));
  }
  const capped = await searchChatMessages('capped keyword', { stateDir, profile: 'alpha' });
  assert.equal(capped.results.length, MAX_CHAT_SEARCH_RESULTS);
  assert.equal(capped.truncated, true);

  const many: { role: 'user' | 'assistant'; text: string }[] = [];
  for (let i = 0; i < MAX_CHAT_SEARCH_MATCHES_PER_CHAT + 5; i += 1) many.push({ role: 'user', text: `repeat hit ${i}` });
  seedChat(stateDir, 'beta', 'many', sessionSummary('beta', 'many', NOW), promptReply(many));
  const perChat = await searchChatMessages('repeat hit', { stateDir, profile: 'beta' });
  assert.equal(perChat.results.length, 1);
  assert.equal(perChat.results[0].matches.length, MAX_CHAT_SEARCH_MATCHES_PER_CHAT, 'one hit per message, capped while collecting');
}));

test('an aborted scan rejects with AbortError instead of scanning on', () => withStateDir(async (stateDir) => {
  for (let i = 0; i < 30; i += 1) {
    seedChat(stateDir, 'alpha', `s${i}`, sessionSummary('alpha', `s${i}`, NOW - i), promptReply([{ role: 'user', text: `needle ${i}` }]));
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    searchChatMessages('needle', { stateDir, signal: controller.signal }),
    (error: unknown) => error instanceof ChatSearchAbortedError
  );
}));

test('a single oversized log line is skipped and reported, not parsed in one piece', () => withStateDir(async (stateDir) => {
  const huge = 'x'.repeat(MAX_LOG_LINE_BYTES + 100);
  const lines = [
    JSON.stringify({ type: 'turn/start', seq: 1, turn: 1, timestamp: NOW }),
    JSON.stringify({ type: 'user/message', seq: 2, turn: 1, text: 'find the needle here', source: 'prompt', timestamp: NOW }),
    `{ not json and enormous ${huge} }`,
    JSON.stringify({ type: 'turn/end', seq: 3, turn: 1, reason: { kind: 'complete' }, timestamp: NOW })
  ].join('\n') + '\n';
  seedChat(stateDir, 'alpha', 'big1', sessionSummary('alpha', 'big1', NOW), lines);
  const response = await searchChatMessages('needle', { stateDir, profile: 'alpha' });
  assert.equal(response.results.length, 1, 'the normal lines are still searched');
  assert.equal(response.skippedLines, 1, 'the oversized line is reported as skipped');
}));

test('a large log does not block the event loop while scanning', () => withStateDir(async (stateDir) => {
  // ~30k tool-call events with long summaries: a synchronous parse+fold of
  // this log stalls the loop for hundreds of ms in one piece.
  const events: ChatSessionEvent[] = [{ type: 'turn/start', seq: 1, turn: 1, timestamp: NOW }];
  let seq = 1;
  const filler = 'x'.repeat(180);
  for (let i = 0; i < 30_000; i += 1) {
    seq += 1;
    events.push({
      type: 'tool/call', seq, turn: 1, toolCallId: `call-${i}`, name: 'bash',
      title: i === 15_000 ? `needle tool title ${filler}` : `Tool call ${i} ${filler}`,
      kind: 'execute', status: i % 2 === 0 ? 'pending' : 'completed',
      locations: ['/repo'], summary: filler, timestamp: NOW + seq
    });
  }
  seq += 1;
  events.push({ type: 'assistant/message', seq, turn: 1, text: 'final answer with the needle inside', backend: 'codex', model: null, usage: null, timestamp: NOW + seq });
  seq += 1;
  events.push({ type: 'turn/end', seq, turn: 1, reason: { kind: 'complete' }, timestamp: NOW + seq });
  seedChat(stateDir, 'alpha', 'big', sessionSummary('alpha', 'big', NOW), events);

  let maxDrift = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    maxDrift = Math.max(maxDrift, now - last - 10);
    last = now;
  }, 10);
  try {
    const response = await searchChatMessages('needle', { stateDir, profile: 'alpha' });
    assert.equal(response.results.length, 1, 'the big log is still searched');
    assert.ok(response.results[0].matches.length >= 2, 'tool title + assistant message hits');
  } finally {
    clearInterval(timer);
  }
  assert.ok(maxDrift < 250, `event loop stalled ${maxDrift}ms during the scan (time-bounded slices should keep it far lower)`);
}));

// --- the HTTP route ---

async function withSearchServer(stateDir: string, node: NodeRoleStatus | undefined, fn: (base: string) => Promise<void>): Promise<void> {
  setChatSessionStoreOptions({ stateDir });
  resetCachedCoordinatorIdentity();
  const identityDir = mkdtempSync(join(tmpdir(), 'gah-chat-search-identity-'));
  const savedIdentityPath = process.env.PARASAUR_COORDINATOR_IDENTITY_PATH;
  process.env.PARASAUR_COORDINATOR_IDENTITY_PATH = join(identityDir, 'coordinator-identity.json');
  resetCachedCoordinatorIdentity();
  const server = http.createServer(createServer(node ? { node } : {}));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    setChatSessionStoreOptions({ stateDir: undefined });
    if (savedIdentityPath === undefined) delete process.env.PARASAUR_COORDINATOR_IDENTITY_PATH;
    else process.env.PARASAUR_COORDINATOR_IDENTITY_PATH = savedIdentityPath;
    resetCachedCoordinatorIdentity();
    rmSync(identityDir, { recursive: true, force: true });
  }
}

test('GET /api/manager-chat/search returns matches and validates its filters', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), promptReply([
    { role: 'user', text: 'how do I rotate the deploy key' },
    { role: 'assistant', text: 'Rotate the deploy key with gah rotate-key, then redeploy.' }
  ]));
  seedChat(stateDir, 'alpha', 'old', sessionSummary('alpha', 'old', NOW - 5_000, 'archived'), promptReply([
    { role: 'user', text: 'deploy key question from the archive' }
  ]));
  seedChat(stateDir, 'beta', 'b1', sessionSummary('beta', 'b1', NOW - 1_000), promptReply([{ role: 'user', text: 'deploy key in beta' }]));
  await withSearchServer(stateDir, undefined, async (base) => {
    const found = await fetch(`${base}/api/manager-chat/search?q=${encodeURIComponent('deploy key')}&profile=alpha`);
    assert.equal(found.status, 200);
    const body = await found.json() as ChatSearchResponse;
    assert.equal(body.results.length, 1, 'archived chat stays out by default');
    assert.equal(body.results[0].sessionId, 's1');
    assert.equal(body.results[0].matches.length, 2);
    assert.ok(body.results[0].matches.every((m) => typeof m.rowId === 'string' && typeof m.index === 'number' && typeof m.snippet === 'string'));

    const withArchived = await fetch(`${base}/api/manager-chat/search?q=deploy+key&profile=alpha&includeArchived=true`);
    const archivedBody = await withArchived.json() as ChatSearchResponse;
    assert.deepEqual(archivedBody.results.map((r) => r.sessionId), ['s1', 'old']);

    // No profile = all projects.
    const all = await fetch(`${base}/api/manager-chat/search?q=deploy+key`);
    const allBody = await all.json() as ChatSearchResponse;
    assert.deepEqual(allBody.results.map((r) => r.profile).sort(), ['alpha', 'beta']);

    // Query validation: missing, empty, repeated, over-long.
    assert.equal((await fetch(`${base}/api/manager-chat/search?profile=alpha`)).status, 400);
    const emptyQ = await fetch(`${base}/api/manager-chat/search?q=%20%20`);
    assert.equal(emptyQ.status, 400);
    assert.equal((await emptyQ.json() as { error: string }).error, 'invalid_query');
    assert.equal((await fetch(`${base}/api/manager-chat/search?q=a&q=b`)).status, 400, 'repeated q is rejected');
    const tooLong = await fetch(`${base}/api/manager-chat/search?q=${'x'.repeat(MAX_CHAT_SEARCH_QUERY_LENGTH + 1)}`);
    assert.equal(tooLong.status, 400);
    assert.equal((await fetch(`${base}/api/manager-chat/search?q=${'x'.repeat(MAX_CHAT_SEARCH_QUERY_LENGTH)}`)).status, 200, 'a query at the cap is accepted');

    // Profile validation: empty, repeated, over-long, control characters.
    for (const bad of ['profile=', 'profile=a&profile=b', `profile=${'p'.repeat(129)}`, 'profile=a%01b']) {
      const response = await fetch(`${base}/api/manager-chat/search?q=x&${bad}`);
      assert.equal(response.status, 400, bad);
      assert.equal((await response.json() as { error: string }).error, 'invalid_profile', bad);
    }
  });
}));

test('independent concurrent searches are never cancelled by each other', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), promptReply([{ role: 'user', text: 'concurrent needle' }]));
  await withSearchServer(stateDir, undefined, async (base) => {
    // Six overlapping requests on distinct connections must all answer 200.
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => fetch(`${base}/api/manager-chat/search?q=needle&profile=alpha`))
    );
    for (const response of responses) {
      assert.equal(response.status, 200, `no 503 supersession: ${response.status}`);
      const body = await response.json() as ChatSearchResponse;
      assert.equal(body.results.length, 1);
    }
  });
}));

test('GET /api/manager-chat/search failures return a stable code without filesystem paths', () => withStateDir(async (stateDir) => {
  const profileDir = join(stateDir, 'project-corrupt');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'sessions.json'), '{ not json');
  await withSearchServer(stateDir, undefined, async (base) => {
    const response = await fetch(`${base}/api/manager-chat/search?q=x&profile=corrupt`);
    assert.equal(response.status, 502);
    const body = await response.json() as { error: string; message: string };
    assert.equal(body.error, 'search_failed');
    assert.ok(!body.message.includes(stateDir), 'no filesystem path is echoed');
  });
}));

test('GET /api/manager-chat/search is rate limited', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), promptReply([{ role: 'user', text: 'anything' }]));
  await withSearchServer(stateDir, undefined, async (base) => {
    let lastStatus = 0;
    for (let i = 0; i < 21; i += 1) {
      const response = await fetch(`${base}/api/manager-chat/search?q=x&profile=alpha`);
      lastStatus = response.status;
    }
    assert.equal(lastStatus, 429, 'the 21st search in a minute is refused');
  });
}));

test('GET /api/manager-chat/search on a worker node is refused like chat listing', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), promptReply([{ role: 'user', text: 'worker visibility probe' }]));
  const worker = { role: 'worker', central_url: 'https://central.test' } as const;
  await withSearchServer(stateDir, worker, async (base) => {
    const search = await fetch(`${base}/api/manager-chat/search?q=probe`);
    assert.equal(search.status, 409, 'search is a central store like the other chat routes');
    const listing = await fetch(`${base}/api/manager-chat/sessions?profile=alpha`);
    assert.equal(listing.status, 409, 'chat listing is refused the same way');
  });
}));
