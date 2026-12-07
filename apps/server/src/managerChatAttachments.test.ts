/**
 * Manager-chat send path with attachments: the full boundary crossing from
 * manager.chat.send's attachment ids to the backend adapter's input -- the
 * store resolves ids to node-local paths, the log records the descriptors,
 * the serving backend receives the attachments in ManagerAttachment form,
 * and the model-facing prompt carries the attachment note that replay
 * (deriveModelHistory + the resolver) reproduces. Deterministic: the real
 * `hermes` registry adapter is monkey-patched (the same pattern as
 * managerChatQuotaHandoffCancel.test.ts), so no agent process is spawned.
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
import { CHAT_ATTACHMENT_LIMITS, removeChatAttachments, storeChatAttachment } from './managerChat/chatAttachments.js';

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
    const image = await storeChatAttachment(profile, 'default', { name: 'shot.png', mimeType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]) }, { stateDir });
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });

    const hermes = resolveAdapter('hermes');
    const originalRunTurn = hermes.runTurn;
    const seenPrompts: string[] = [];
    const seenHistories: { role: string; text: string }[][] = [];
    let seen: ManagerAttachment[] | undefined;
    hermes.runTurn = async (_conversation, input) => {
      seen = input.attachments;
      seenPrompts.push(input.prompt);
      seenHistories.push(input.history.map((turn) => ({ role: turn.role, text: turn.text })));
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
      // The model-facing prompt carries the attachment note with the
      // stored paths; the turn is never delivered text-only.
      assert.match(seenPrompts[0], /Attached files/);
      assert.match(seenPrompts[0], /notes|data\.csv/);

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

      // The follow-up turn replays the first turn's attachments through
      // the history channel (ACP backends catch up via historyDelta, the
      // prompt carries only the new message): content survives replay with
      // the stored path, and an attachment-only turn never replays empty.
      await sendManagerChatMessage(profile, 'and now?', 'req-2', undefined, undefined, undefined, {}, []);
      const replayedUser = seenHistories[1].find((turn) => turn.role === 'user');
      assert.ok(replayedUser, 'the replayed history carries the first user turn');
      assert.match(replayedUser.text, /Attached files \(stored on this machine; read them at these paths\)/);
      assert.match(replayedUser.text, /- shot\.png \(image\): /);
      assert.match(replayedUser.text, /- data\.csv: /);
      assert.ok(replayedUser.text.includes(image.path), 'replay names the stored path');
      assert.match(seenPrompts[1], /and now\?/);
    } finally {
      hermes.runTurn = originalRunTurn;
    }
  });
});

test('an attachment-only turn reaches the backend with the note as its prompt', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    const hermes = resolveAdapter('hermes');
    const originalRunTurn = hermes.runTurn;
    let prompt = '';
    hermes.runTurn = async (_conversation, input) => {
      prompt = input.prompt;
      return { reply: 'read it', model: null, usage: null };
    };
    try {
      await sendManagerChatMessage(profile, '', 'req-1', undefined, undefined, undefined, {}, [file.id]);
      // The skill preamble may lead the prompt; the user turn itself is
      // only the note -- never an empty message.
      assert.match(prompt, /Attached files \(stored on this machine; read them at these paths\):\n- data\.csv: /);
      assert.ok(prompt.includes(file.path));
    } finally {
      hermes.runTurn = originalRunTurn;
    }
  });
});

test('replay marks reclaimed attachments as unavailable', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const file = await storeChatAttachment(profile, 'default', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    const hermes = resolveAdapter('hermes');
    const originalRunTurn = hermes.runTurn;
    const histories: { role: string; text: string }[][] = [];
    hermes.runTurn = async (_conversation, input) => {
      histories.push(input.history.map((turn) => ({ role: turn.role, text: turn.text })));
      return { reply: 'ok', model: null, usage: null };
    };
    try {
      await sendManagerChatMessage(profile, 'look', 'req-1', undefined, undefined, undefined, {}, [file.id]);
      // The chat's storage is reclaimed (archive or discard): replay must
      // say the attachment is gone, not point at a missing file.
      removeChatAttachments(profile, 'default', { stateDir });
      await sendManagerChatMessage(profile, 'again', 'req-2', undefined, undefined, undefined, {}, []);
      const replayedUser = histories[1].find((turn) => turn.role === 'user');
      assert.ok(replayedUser, 'the replayed history carries the first user turn');
      assert.match(replayedUser.text, /data\.csv: no longer available \(the uploaded file was reclaimed\)/);
    } finally {
      hermes.runTurn = originalRunTurn;
    }
  });
});

test('a missing attachment id, a bad id shape, or attachments on a slash command fail the send clearly', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const stored = await storeChatAttachment(profile, 'default', { name: 'a.txt', mimeType: null, bytes: new Uint8Array([1]) }, { stateDir });
    await assert.rejects(
      sendManagerChatMessage(profile, 'hello', 'req-1', undefined, undefined, undefined, {}, ['missing-id']),
      /not a valid attachment id/
    );
    await assert.rejects(
      sendManagerChatMessage(profile, 'hello', 'req-2', undefined, undefined, undefined, {}, ['0000000000000000']),
      /no longer available/
    );
    await assert.rejects(
      sendManagerChatMessage(profile, '/clear', 'req-3', undefined, undefined, undefined, {}, [stored.id]),
      /Slash commands cannot carry attachments/
    );
    // The rejected sends left no turn behind.
    assert.equal(loadLog(profile, { stateDir }).length, 0);
  });
});

test('the per-message count limit is enforced at send, not as a lifetime session cap', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    const ids: string[] = [];
    for (let index = 0; index < CHAT_ATTACHMENT_LIMITS.maxPerMessage + 1; index += 1) {
      const stored = await storeChatAttachment(profile, 'default', { name: `f${index}.txt`, mimeType: null, bytes: new Uint8Array([1]) }, { stateDir });
      ids.push(stored.id);
    }
    await assert.rejects(
      sendManagerChatMessage(profile, 'all of them', 'req-1', undefined, undefined, undefined, {}, ids),
      /at most 20 attachments/
    );
    // The first 20 send fine: the cap is per message, and the pending
    // uploads were never counted at upload time.
    const hermes = resolveAdapter('hermes');
    const originalRunTurn = hermes.runTurn;
    hermes.runTurn = async () => ({ reply: 'ok', model: null, usage: null });
    try {
      await sendManagerChatMessage(profile, 'most of them', 'req-2', undefined, undefined, undefined, {}, ids.slice(0, CHAT_ATTACHMENT_LIMITS.maxPerMessage));
    } finally {
      hermes.runTurn = originalRunTurn;
    }
  });
});

test('replayed attachments carry the sending principal: a foreign device cannot pull them back into context', { timeout: 20_000 }, async () => {
  await withIsolatedChat(async (profile, stateDir) => {
    // An earlier turn sent an owner-uploaded attachment.
    const file = await storeChatAttachment(profile, 'default', { name: 'owner-secret.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    const hermes = resolveAdapter('hermes');
    const originalRunTurn = hermes.runTurn;
    const histories: { role: string; text: string }[][] = [];
    hermes.runTurn = async (_conversation, input) => {
      histories.push(input.history.map((turn) => ({ role: turn.role, text: turn.text })));
      return { reply: 'ok', model: null, usage: null };
    };
    try {
      await sendManagerChatMessage(profile, 'here is the data', 'req-1', undefined, undefined, undefined, {}, [file.id]);

      // A text-only follow-up from a DIFFERENT paired device: the replayed
      // history must not hand it the owner's attachment content.
      await sendManagerChatMessage(profile, 'summarize that file again', 'req-2', undefined, undefined, undefined,
        { attachmentPrincipal: { kind: 'device', id: 'phone-b' } }, []);
      let replayed = histories[1].find((turn) => turn.role === 'user');
      assert.ok(replayed);
      assert.match(replayed.text, /owner-secret\.csv: no longer available \(the uploaded file was reclaimed\)/);
      assert.ok(!replayed.text.includes(file.path), 'the stored path never reaches the foreign device');

      // The owner CAN replay the same attachment in a shared chat.
      await sendManagerChatMessage(profile, 'summarize it', 'req-3', undefined, undefined, undefined,
        { attachmentPrincipal: { kind: 'owner' } }, []);
      replayed = histories[2].find((turn) => turn.role === 'user');
      assert.ok(replayed);
      assert.match(replayed.text, /- owner-secret\.csv: /);
      assert.ok(replayed.text.includes(file.path));

      // A credentialless trusted-LAN socket gets nothing at all.
      await sendManagerChatMessage(profile, 'and for me?', 'req-4', undefined, undefined, undefined,
        { attachmentPrincipal: { kind: 'credentialless' } }, []);
      replayed = histories[3].find((turn) => turn.role === 'user');
      assert.ok(replayed);
      assert.match(replayed.text, /owner-secret\.csv: no longer available \(the uploaded file was reclaimed\)/);
      assert.ok(!replayed.text.includes(file.path));

      // The uploading device replays its own upload fine.
      const deviceFile = await storeChatAttachment(profile, 'default', { name: 'device-file.txt', mimeType: null, bytes: new Uint8Array([1]), uploadedBy: 'phone-b' }, { stateDir });
      await sendManagerChatMessage(profile, 'mine too', 'req-5', undefined, undefined, undefined,
        { attachmentPrincipal: { kind: 'device', id: 'phone-b' } }, [deviceFile.id]);
      await sendManagerChatMessage(profile, 'again please', 'req-6', undefined, undefined, undefined,
        { attachmentPrincipal: { kind: 'device', id: 'phone-b' } }, []);
      const ownTurn = histories[5].find((turn) => turn.role === 'user' && turn.text.includes('device-file.txt'));
      assert.ok(ownTurn, 'the device sees its own sent attachment in the replay');
      assert.ok(ownTurn.text.includes(deviceFile.path), 'own uploads replay with their stored path');
    } finally {
      hermes.runTurn = originalRunTurn;
    }
  });
});
