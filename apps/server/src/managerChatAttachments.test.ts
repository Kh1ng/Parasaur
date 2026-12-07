/**
 * Manager-chat send path with attachments: the full boundary crossing from
 * manager.chat.send's attachment ids to the backend adapter's input -- the
 * store resolves ids to node-local paths, the log records the descriptors,
 * and the serving backend receives the attachments in ManagerAttachment
 * form. Deterministic: the real `hermes` registry adapter is monkey-patched
 * (the same pattern as managerChatQuotaHandoffCancel.test.ts), so no agent
 * process is spawned.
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
import { storeChatAttachment } from './managerChat/chatAttachments.js';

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

test('a send resolves attachment ids to stored paths for the backend and logs the descriptors', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const image = storeChatAttachment(profile, 'default', { name: 'shot.png', mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) }, { stateDir });
    const file = storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });

    const hermes = resolveAdapter('hermes');
    const originalRunTurn = hermes.runTurn;
    let seen: ManagerAttachment[] | undefined;
    hermes.runTurn = async (_conversation, input) => {
      seen = input.attachments;
      return { reply: 'got both files', model: null, usage: null };
    };

    try {
      const { turn, cancelled } = await sendManagerChatMessage(profile, 'review these', 'req-1', undefined, undefined, undefined, {}, [image.id, file.id]);
      assert.equal(cancelled, false);
      assert.equal(turn.text, 'got both files');
      assert.ok(seen, 'the backend adapter received the attachments');
      assert.equal(seen.length, 2);
      assert.equal(seen[0].kind, 'image');
      assert.equal(seen[1].kind, 'file');
      assert.equal(seen[0].path, image.path);
      assert.equal(seen[1].path, file.path);

      // The durable log carries the descriptors (never the storage path)...
      const logged = loadLog(profile, { stateDir }).find((event) => event.type === 'user/message' && event.source === 'prompt');
      const loggedAttachments = logged?.type === 'user/message' ? logged.attachments : undefined;
      assert.equal(loggedAttachments?.length, 2);
      assert.equal(loggedAttachments[0].name, 'shot.png');
      assert.equal(loggedAttachments[1].kind, 'file');
      assert.ok(!JSON.stringify(loggedAttachments).includes(image.path), 'the log never carries node-local storage paths');
      // ...and the folded transcript shows the attachments again.
      const view = foldSession(profile, { stateDir });
      const userTurn = view.turns.find((candidate) => candidate.role === 'user');
      assert.equal(userTurn?.attachments?.length, 2);
      assert.equal(userTurn.attachments[0].name, 'shot.png');
    } finally {
      hermes.runTurn = originalRunTurn;
    }
  });
});

test('a missing attachment id, or attachments on a slash command, fail the send clearly', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const stored = storeChatAttachment(profile, 'default', { name: 'a.txt', mimeType: null, bytes: new Uint8Array([1]) }, { stateDir });
    await assert.rejects(
      sendManagerChatMessage(profile, 'hello', 'req-1', undefined, undefined, undefined, {}, ['missing-id']),
      /missing-id.*no longer available/
    );
    await assert.rejects(
      sendManagerChatMessage(profile, '/clear', 'req-2', undefined, undefined, undefined, {}, [stored.id]),
      /Slash commands cannot carry attachments/
    );
    // The rejected sends left no turn behind.
    assert.equal(loadLog(profile, { stateDir }).length, 0);
  });
});
