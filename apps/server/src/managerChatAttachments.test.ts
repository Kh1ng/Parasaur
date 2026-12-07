/**
 * Manager-chat send path with attachments: manager.chat.send's ids are
 * resolved, authorized, read and logged under the store lock; the backend
 * receives bytes (never a path); the log keeps descriptors; replay names
 * attachments and offers a cold replay only what the sender may use.
 * Deterministic: the real `claude` registry adapter is monkey-patched (the
 * pattern of managerChatQuotaHandoffCancel.test.ts), so no agent spawns.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { resolveAdapter, type ManagerAttachment } from './managerChat/registry.js';
import {
  sendManagerChatMessage,
  setChatSessionStoreOptions,
  setSessionLogOptions
} from './managerChat/ManagerChatManager.js';
import { loadLog, foldSession } from './managerChat/sessionLog.js';
import { CHAT_ATTACHMENT_LIMITS, deleteChatAttachment, listChatAttachments, removeChatAttachments, storeChatAttachment, withAttachmentStoreLock, type ChatAttachmentPrincipal } from './managerChat/chatAttachments.js';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../tests/fixtures');

async function withIsolatedChat<T>(run: (profile: string, dir: string) => Promise<T>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gah-chat-send-attachments-'));
  const savedEnv = { ...process.env };
  process.env.PARASAUR_BINARY = join(fixtures, 'gah', 'gah');
  process.env.PARASAUR_GATEWAY_SETTINGS_PATH = join(dir, 'gateway.json');
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(dir, 'manager-chat.json');
  process.env.TDAI_GATEWAY_URL = 'http://127.0.0.1:1';
  setSessionLogOptions({ stateDir: join(dir, 'chat') });
  setChatSessionStoreOptions({ stateDir: join(dir, 'chat') });
  try {
    await run(`send-attachments-${Date.now()}`, join(dir, 'chat'));
  } finally {
    process.env = savedEnv;
    rmSync(dir, { recursive: true, force: true });
  }
}


type Seen = { prompt: string; history: { role: string; text: string; attachments?: { id: string }[] }[]; attachments?: ManagerAttachment[]; replay?: (ids: string[]) => { attachments: ManagerAttachment[]; omitted: string[] } };

/** Patches the claude adapter for one test and records every turn. */
async function withClaude(run: (seen: Seen[]) => Promise<void>): Promise<void> {
  const claude = resolveAdapter('claude');
  const original = claude.runTurn;
  const seen: Seen[] = [];
  claude.runTurn = async (_conversation, input) => {
    seen.push({ prompt: input.prompt, history: input.history, attachments: input.attachments, replay: input.loadHistoryAttachments });
    return { reply: 'ok', model: null, usage: null };
  };
  try {
    await run(seen);
  } finally {
    claude.runTurn = original;
  }
}

const send = (profile: string, message: string, ids: string[], principal?: ChatAttachmentPrincipal, backend = 'claude') =>
  sendManagerChatMessage(profile, message, `req-${Math.random()}`, undefined, backend, undefined, principal ? { attachmentPrincipal: principal } : {}, ids);

test('a send delivers bytes, logs descriptors, and replays names -- no node-local path anywhere', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const image = await storeChatAttachment(profile, 'default', { name: 'shot.png', mimeType: 'image/png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') }, { stateDir });
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    await withClaude(async (seen) => {
      await send(profile, 'review these', [image.id, file.id]);
      assert.deepEqual(seen[0].attachments?.map((attachment) => attachment.kind), ['image', 'file']);
      assert.equal(seen[0].attachments?.[1].data.toString('utf8'), 'a,b');
      assert.match(seen[0].prompt, /review these\n\nAttached files:\n- shot\.png \(image\)\n- data\.csv$/);

      const logged = loadLog(profile, { stateDir }).find((event) => event.type === 'user/message' && event.source === 'prompt');
      assert.deepEqual(logged?.type === 'user/message' ? logged.attachments?.map((attachment) => Object.keys(attachment).sort()) : null,
        [['id', 'kind', 'mimeType', 'name', 'size'], ['id', 'kind', 'mimeType', 'name', 'size']]);
      const userTurn = foldSession(profile, { stateDir }).turns.find((candidate) => candidate.role === 'user');
      assert.equal(userTurn?.attachments?.length, 2);

      await send(profile, 'and now?', []);
      const replayed = seen[1].history.find((turn) => turn.role === 'user');
      // The replayed prompt equals the delivered one, so a warm backend's
      // history catch-up matches and no restart is forced.
      assert.equal(replayed?.text, seen[0].prompt);
      assert.deepEqual(replayed?.attachments?.map((attachment) => attachment.id), [image.id, file.id]);
      assert.equal(seen[1].replay?.([image.id, file.id]).attachments.length, 2, 'a cold replay can re-send them');
      assert.ok(!JSON.stringify([seen.map(({ prompt, history }) => ({ prompt, history })), loadLog(profile, { stateDir })]).includes(stateDir));
    });
  });
});

test('an attachment-only turn reaches the backend with the note as its prompt', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    await withClaude(async (seen) => {
      await send(profile, '', [file.id]);
      assert.match(seen[0].prompt, /Attached files:\n- data\.csv$/);
    });
  });
});

test('replay marks reclaimed attachments as unavailable and offers no bytes', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    await withClaude(async (seen) => {
      await send(profile, 'look', [file.id]);
      removeChatAttachments(profile, 'default', { stateDir });
      await send(profile, 'again', []);
      const replayed = seen[1].history.find((turn) => turn.role === 'user');
      assert.match(replayed?.text ?? '', /- data\.csv: no longer available/);
      assert.equal(replayed?.attachments, undefined);
      assert.deepEqual(seen[1].replay?.([file.id]).attachments, []);
    });
  });
});

test('bad, missing, foreign or slash-command attachments fail the send clearly and log nothing', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const stored = await storeChatAttachment(profile, 'default', { name: 'a.txt', mimeType: null, bytes: new TextEncoder().encode('a'), principal: { kind: 'device', id: 'phone' } }, { stateDir });
    await withClaude(async (seen) => {
      await assert.rejects(send(profile, 'hello', ['missing-id']), /not a valid attachment id/);
      await assert.rejects(send(profile, 'hello', ['0000000000000000']), /no longer available/);
      await assert.rejects(send(profile, '/clear', [stored.id]), /Slash commands cannot carry attachments/);
      await assert.rejects(send(profile, 'hello', [stored.id], { kind: 'device', id: 'tablet' }), /another principal/);
      await assert.rejects(send(profile, 'hello', [stored.id], { kind: 'device', id: 'gitlab-user' }), /another principal/);
      await assert.rejects(send(profile, 'hello', [stored.id], { kind: 'credentialless' }), /Trusted-LAN/);
      assert.equal(seen.length, 0);
    });
    assert.equal(loadLog(profile, { stateDir }).length, 0);
  });
});

test('Vibe and AGY refuse a send with attachments with a stable error, never a silent drop', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const stored = await storeChatAttachment(profile, 'default', { name: 'a.txt', mimeType: null, bytes: new TextEncoder().encode('a') }, { stateDir });
    for (const backend of ['vibe', 'agy']) {
      await assert.rejects(send(profile, 'hello', [stored.id], undefined, backend),
        new RegExp(`^Error: Attachments are not supported on the ${backend} backend yet\\. Switch this chat to Claude or Codex, or remove the files\\.$`));
    }
    assert.equal(loadLog(profile, { stateDir }).length, 0);
    assert.equal(listChatAttachments(profile, 'default', { stateDir }).length, 1, 'the upload is kept for a retry');
  });
});

test('the per-message count limit is enforced at send, not as a lifetime session cap', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const ids: string[] = [];
    for (let index = 0; index < CHAT_ATTACHMENT_LIMITS.maxPerMessage + 1; index += 1) {
      ids.push((await storeChatAttachment(profile, 'default', { name: `f${index}.txt`, mimeType: null, bytes: new TextEncoder().encode('x') }, { stateDir })).id);
    }
    await withClaude(async () => {
      await assert.rejects(send(profile, 'all of them', ids), /at most 20 attachments/);
      await send(profile, 'most of them', ids.slice(0, CHAT_ATTACHMENT_LIMITS.maxPerMessage));
    });
  });
});

test('replay follows the sender: the owner replays a device upload, others only their own', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const deviceFile = await storeChatAttachment(profile, 'default', { name: 'device.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b'), principal: { kind: 'device', id: 'phone' } }, { stateDir });
    await withClaude(async (seen) => {
      await send(profile, 'from my phone', [deviceFile.id], { kind: 'device', id: 'phone' });
      const replayFor = async (principal: Parameters<typeof send>[3]) => {
        await send(profile, 'again', [], principal);
        const last = seen[seen.length - 1];
        return { turn: last.history.find((turn) => turn.role === 'user'), bytes: last.replay?.([deviceFile.id]).attachments ?? [] };
      };
      const owner = await replayFor({ kind: 'owner' });
      assert.doesNotMatch(owner.turn?.text ?? '', /no longer available/);
      assert.equal(owner.bytes.length, 1, 'the owner uses a paired device\'s attachment in a shared chat');
      const phone = await replayFor({ kind: 'device', id: 'phone' });
      assert.equal(phone.bytes.length, 1);
      for (const principal of [{ kind: 'device', id: 'tablet' }, { kind: 'device', id: 'gitlab-user' }, { kind: 'credentialless' }] as const) {
        const other = await replayFor(principal);
        assert.match(other.turn?.text ?? '', /device\.csv: no longer available/, principal.kind);
        assert.equal(other.turn?.attachments, undefined);
        assert.deepEqual(other.bytes, []);
      }
    });
  });
});

test('a discard that takes the store lock first wins: the send fails instead of logging deleted bytes', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const file = await storeChatAttachment(profile, 'default', { name: 'a.txt', mimeType: null, bytes: new TextEncoder().encode('a') }, { stateDir });
    await withClaude(async (seen) => {
      let release!: () => void;
      const held = withAttachmentStoreLock(() => new Promise<void>((resolve) => { release = resolve; }));
      await new Promise((resolve) => setImmediate(resolve));
      const discard = deleteChatAttachment(profile, 'default', file.id, { kind: 'owner' }, { stateDir });
      const sending = send(profile, 'with file', [file.id]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await held;
      await discard;
      await assert.rejects(sending, /no longer available/);
      assert.equal(seen.length, 0);
      assert.ok(!loadLog(profile, { stateDir }).some((event) => event.type === 'user/message' && event.attachments?.length));
    });
  });
});

test('a quota handoff never moves an attachment turn to a backend that cannot take the files', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    process.env.PARASAUR_FIXTURE_QUOTA_ROUTES = '["vibe","codex"]';
    const adapters = Object.fromEntries(['claude', 'vibe', 'codex'].map((id) => [id, resolveAdapter(id)]));
    const originals = Object.fromEntries(Object.entries(adapters).map(([id, adapter]) => [id, adapter.runTurn]));
    const reached: string[] = [];
    adapters.claude.runTurn = async () => { reached.push('claude'); throw new Error("You've hit your usage limit."); };
    adapters.vibe.runTurn = async () => { reached.push('vibe'); return { reply: 'vibe', model: null, usage: null }; };
    adapters.codex.runTurn = async (_conversation, input) => { reached.push(`codex:${input.attachments?.length ?? 0}`); return { reply: 'codex', model: null, usage: null }; };
    try {
      const { turn } = await send(profile, 'read this', [file.id]);
      assert.equal(turn.text, 'codex');
      assert.deepEqual(reached, ['claude', 'codex:1']);
      // With only an unsupported fallback, the handoff fails instead of
      // completing without the files.
      process.env.PARASAUR_FIXTURE_QUOTA_ROUTES = '["vibe"]';
      reached.length = 0;
      adapters.codex.runTurn = async () => { throw new Error("You've hit your usage limit."); };
      await assert.rejects(sendManagerChatMessage(profile, 'again', 'req-x', undefined, 'codex', undefined, {}, [file.id]), /usage limit/);
      assert.ok(!reached.includes('vibe'));
    } finally {
      for (const [id, adapter] of Object.entries(adapters)) adapter.runTurn = originals[id];
    }
  });
});

test('history for a backend without attachments says the files are not available to it', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    const vibe = resolveAdapter('vibe');
    const original = vibe.runTurn;
    let history = '';
    vibe.runTurn = async (_conversation, input) => {
      history = input.history.map((turn) => turn.text).join('\n');
      return { reply: 'ok', model: null, usage: null };
    };
    try {
      await withClaude(async () => { await send(profile, 'look', [file.id]); });
      await send(profile, 'and on vibe?', [], undefined, 'vibe');
      assert.match(history, /- data\.csv: not available to this backend/);
    } finally {
      vibe.runTurn = original;
    }
  });
});

test('a cold replay re-sends only a small budget of earlier files, newest first, and names the rest', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const ids: string[] = [];
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      ids.push((await storeChatAttachment(profile, 'default', { name, mimeType: null, bytes: new TextEncoder().encode(name) }, { stateDir })).id);
    }
    await withClaude(async (seen) => {
      await send(profile, 'first', [ids[0]]);
      await send(profile, 'second', [ids[1], ids[2]]);
      await send(profile, 'third', []);
      const replay = seen[2].replay?.(ids);
      assert.ok(replay);
      assert.ok(replay.attachments.length <= CHAT_ATTACHMENT_LIMITS.maxReplayCount);
      assert.ok(replay.attachments.reduce((sum, attachment) => sum + attachment.size, 0) <= CHAT_ATTACHMENT_LIMITS.maxReplayBytes);
      assert.deepEqual(replay.attachments.map((attachment) => attachment.name).slice(-1), ['c.txt']);
    });
  });
});
