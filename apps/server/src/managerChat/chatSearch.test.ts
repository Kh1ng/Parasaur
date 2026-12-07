import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatSearchResponse, ChatSessionEvent, ChatSessionSummary, NodeRoleStatus } from '@git-agent-harness/contracts';
import { findTextMatches, highlightParts, snippetAround } from '@git-agent-harness/shared';
import { resetCachedCoordinatorIdentity } from '../coordinatorIdentity.js';
import { createServer } from '../server.js';
import { setChatSessionStoreOptions } from './chatSessions.js';
import { appendEvents } from './sessionLog.js';
import {
  MAX_CHAT_SEARCH_MATCHES_PER_CHAT,
  MAX_CHAT_SEARCH_QUERY_LENGTH,
  MAX_CHAT_SEARCH_RESULTS,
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
 * index) + its event log. */
function seedChat(stateDir: string, profile: string, sessionId: string | null, summary: ChatSessionSummary | null, messages: { role: 'user' | 'assistant'; text: string }[]): void {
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
  appendEvents(profile, events, opts);
}

async function withStateDir(fn: (stateDir: string) => Promise<void> | void): Promise<void> {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-chat-search-'));
  try {
    await fn(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

// --- snippet / highlight helper (shared with the web UI) ---

test('findTextMatches finds every case-insensitive occurrence with original casing', () => {
  assert.deepEqual(findTextMatches('Fix the FLAKY test, flaky again', 'flaky'), [
    { index: 8, text: 'FLAKY' },
    { index: 20, text: 'flaky' }
  ]);
  assert.deepEqual(findTextMatches('nothing here', 'absent'), []);
  assert.deepEqual(findTextMatches('anything', '   '), []);
  assert.deepEqual(findTextMatches('', 'x'), []);
});

test('snippetAround centers the window on the hit and trims with ellipses', () => {
  const text = `${'a'.repeat(100)}NEEDLE${'b'.repeat(100)}`;
  const snippet = snippetAround(text, 100, 6, 10);
  assert.equal(snippet, `…${'a'.repeat(10)}NEEDLE${'b'.repeat(10)}…`);
  assert.equal(snippetAround('short needle', 6, 6, 60), 'short needle');
});

test('highlightParts splits text into plain and matched parts', () => {
  assert.deepEqual(highlightParts('Fix the FLAKY test', 'flaky'), [
    { text: 'Fix the ', match: false },
    { text: 'FLAKY', match: true },
    { text: ' test', match: false }
  ]);
  assert.deepEqual(highlightParts('no hits', 'zzz'), [{ text: 'no hits', match: false }]);
  // The query is treated literally, never as a pattern.
  assert.deepEqual(highlightParts('a.b axb', '.'), [
    { text: 'a', match: false },
    { text: '.', match: true },
    { text: 'b axb', match: false }
  ]);
});

// --- searchChatMessages over the stored logs ---

test('search finds message text with position, snippet and match, case-insensitively', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), [
    { role: 'user', text: 'please fix the login bug' },
    { role: 'assistant', text: 'I found the LOGIN bug in auth.ts and patched it.' }
  ]);
  const response = await searchChatMessages('login', { stateDir, profile: 'alpha' });
  assert.equal(response.query, 'login');
  assert.equal(response.truncated, false);
  assert.equal(response.results.length, 1);
  const result = response.results[0];
  assert.equal(result.profile, 'alpha');
  assert.equal(result.sessionId, 's1');
  assert.equal(result.title, 'alpha s1');
  assert.equal(result.matches.length, 2);
  // Transcript positions: the user message is index 0, the assistant reply index 1.
  assert.deepEqual(result.matches.map((m) => m.index), [0, 1]);
  assert.equal(result.matches[0].role, 'user');
  assert.equal(result.matches[0].match, 'login');
  assert.equal(result.matches[1].match, 'LOGIN');
  assert.ok(result.matches[1].snippet.includes('LOGIN'));
  assert.ok(result.matches[1].snippet.startsWith('I found the '));
}));

test('search with no hits returns an empty result list', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), [
    { role: 'user', text: 'hello there' }
  ]);
  const response = await searchChatMessages('zebra', { stateDir, profile: 'alpha' });
  assert.deepEqual(response.results, []);
  assert.equal(response.truncated, false);
}));

test('archived chats are excluded unless asked for', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 'live1', sessionSummary('alpha', 'live1', NOW), [
    { role: 'user', text: 'deploy checklist' }
  ]);
  seedChat(stateDir, 'alpha', 'arch1', sessionSummary('alpha', 'arch1', NOW - 1_000, 'archived'), [
    { role: 'user', text: 'deploy checklist from last week' }
  ]);
  const liveOnly = await searchChatMessages('deploy', { stateDir, profile: 'alpha' });
  assert.deepEqual(liveOnly.results.map((r) => r.sessionId), ['live1']);
  const withArchived = await searchChatMessages('deploy', { stateDir, profile: 'alpha', includeArchived: true });
  assert.deepEqual(withArchived.results.map((r) => r.sessionId), ['live1', 'arch1']);
  assert.equal(withArchived.results[1].outcome, 'archived');
}));

test('the profile filter limits the scan to one project', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 'a1', sessionSummary('alpha', 'a1', NOW), [{ role: 'user', text: 'shared keyword' }]);
  seedChat(stateDir, 'beta', 'b1', sessionSummary('beta', 'b1', NOW), [{ role: 'user', text: 'shared keyword' }]);
  const all = await searchChatMessages('shared', { stateDir });
  assert.deepEqual(all.results.map((r) => r.profile).sort(), ['alpha', 'beta']);
  const one = await searchChatMessages('shared', { stateDir, profile: 'beta' });
  assert.deepEqual(one.results.map((r) => r.profile), ['beta']);
}));

test('the default (index-less) conversation is searchable too', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', null, null, [{ role: 'user', text: 'legacy default chat topic' }]);
  const response = await searchChatMessages('legacy', { stateDir, profile: 'alpha' });
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].sessionId, 'default');
}));

test('result and per-chat match caps bound the scan', () => withStateDir(async (stateDir) => {
  for (let i = 0; i < MAX_CHAT_SEARCH_RESULTS + 2; i += 1) {
    seedChat(stateDir, 'alpha', `s${i}`, sessionSummary('alpha', `s${i}`, NOW - i), [
      { role: 'user', text: `capped keyword number ${i}` }
    ]);
  }
  const capped = await searchChatMessages('capped keyword', { stateDir, profile: 'alpha' });
  assert.equal(capped.results.length, MAX_CHAT_SEARCH_RESULTS);
  assert.equal(capped.truncated, true);

  const manyHits: { role: 'user' | 'assistant'; text: string }[] = [];
  for (let i = 0; i < MAX_CHAT_SEARCH_MATCHES_PER_CHAT + 5; i += 1) {
    manyHits.push({ role: 'user', text: `repeat hit ${i}` });
    manyHits.push({ role: 'assistant', text: `repeat hit ${i} answer` });
  }
  seedChat(stateDir, 'beta', 'many', sessionSummary('beta', 'many', NOW), manyHits);
  const perChat = await searchChatMessages('repeat hit', { stateDir, profile: 'beta' });
  assert.equal(perChat.results.length, 1);
  assert.equal(perChat.results[0].matches.length, MAX_CHAT_SEARCH_MATCHES_PER_CHAT);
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

test('GET /api/manager-chat/search returns matches and enforces the query caps', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), [
    { role: 'user', text: 'how do I rotate the deploy key' },
    { role: 'assistant', text: 'Rotate the deploy key with gah rotate-key, then redeploy.' }
  ]);
  seedChat(stateDir, 'alpha', 'old', sessionSummary('alpha', 'old', NOW - 5_000, 'archived'), [
    { role: 'user', text: 'deploy key question from the archive' }
  ]);
  await withSearchServer(stateDir, undefined, async (base) => {
    const found = await fetch(`${base}/api/manager-chat/search?q=${encodeURIComponent('deploy key')}&profile=alpha`);
    assert.equal(found.status, 200);
    const body = await found.json() as ChatSearchResponse;
    assert.equal(body.results.length, 1, 'archived chat stays out by default');
    assert.equal(body.results[0].sessionId, 's1');
    assert.equal(body.results[0].matches.length, 2);

    const withArchived = await fetch(`${base}/api/manager-chat/search?q=deploy+key&profile=alpha&includeArchived=true`);
    const archivedBody = await withArchived.json() as ChatSearchResponse;
    assert.deepEqual(archivedBody.results.map((r) => r.sessionId), ['s1', 'old']);

    assert.equal((await fetch(`${base}/api/manager-chat/search?profile=alpha`)).status, 400, 'missing q is rejected');
    const tooLong = await fetch(`${base}/api/manager-chat/search?q=${'x'.repeat(MAX_CHAT_SEARCH_QUERY_LENGTH + 1)}`);
    assert.equal(tooLong.status, 400, 'over-long q is rejected');
    const atCap = await fetch(`${base}/api/manager-chat/search?q=${'x'.repeat(MAX_CHAT_SEARCH_QUERY_LENGTH)}`);
    assert.equal(atCap.status, 200, 'a query at the cap is accepted');
  });
}));

test('GET /api/manager-chat/search on a worker node is refused like chat listing', () => withStateDir(async (stateDir) => {
  seedChat(stateDir, 'alpha', 's1', sessionSummary('alpha', 's1', NOW), [
    { role: 'user', text: 'worker visibility probe' }
  ]);
  const worker = { role: 'worker', central_url: 'https://central.test' } as const;
  await withSearchServer(stateDir, worker, async (base) => {
    const search = await fetch(`${base}/api/manager-chat/search?q=probe`);
    assert.equal(search.status, 409, 'search is a central store like the other chat routes');
    const listing = await fetch(`${base}/api/manager-chat/sessions?profile=alpha`);
    assert.equal(listing.status, 409, 'chat listing is refused the same way');
  });
}));
