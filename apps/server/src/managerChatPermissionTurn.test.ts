import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProfileSummary } from '@git-agent-harness/contracts';
import { RegistryService } from './registryService.js';
import { configureChatRouting } from './chatRouting.js';
import { notePolicyChange, respondManagerChatPermission, sendManagerChatMessage, setSessionLogOptions } from './managerChat/ManagerChatManager.js';
import { resolveAdapter, type ManagerAdapter } from './managerChat/registry.js';
import { readLog } from './managerChat/sessionLog.js';
import type { PermissionActor } from './managerChat/permissionPolicy.js';

// PR #1759 review: a backend whose native permissions are fixed for a whole
// turn (Codex, AGY, Vibe) starts in the mode of whoever started the turn,
// and a lowering during the turn is stated in the chat.
test('a turn starts its backend in the initiator\'s mode and records a mid-turn lowering', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gah-permission-turn-'));
  const saved = { ...process.env };
  Object.assign(process.env, {
    PARASAUR_GATEWAY_SETTINGS_PATH: join(root, 'gateway.json'),
    TDAI_GATEWAY_URL: 'http://127.0.0.1:1',
    PARASAUR_BINARY: new URL('../tests/fixtures/gah/gah', import.meta.url).pathname,
    PARASAUR_FIXTURE_PROFILE_LIST: join(root, 'profiles.json'),
    PARASAUR_PROJECT_CATALOG_PATH: join(root, 'projects.json'),
    PARASAUR_COORDINATOR_IDENTITY_PATH: join(root, 'identity.json'),
    PARASAUR_MANAGER_CHAT_SETTINGS_PATH: join(root, 'manager.json')
  });
  const fixture: ProfileSummary = JSON.parse(readFileSync(new URL('../tests/fixtures/gah/responses/profile-list.json', import.meta.url), 'utf8'))[0];
  const profile = { ...fixture, name: 'mode-turn', local_path: root, worktree_base: join(root, 'worktrees') };
  writeFileSync(process.env.PARASAUR_FIXTURE_PROFILE_LIST!, JSON.stringify([profile]));
  configureChatRouting(new RegistryService(join(root, 'registry.json')));
  setSessionLogOptions({ stateDir: root });
  const codex = resolveAdapter('codex');
  const original = { ...codex };
  t.mock.method(console, 'warn', () => {});
  t.after(() => {
    Object.assign(codex, original);
    setSessionLogOptions({});
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const modes: unknown[] = [];
  let started!: () => void;
  let release!: () => void;
  Object.assign(codex, {
    async runTurn(_conversation: unknown, input: Parameters<ManagerAdapter['runTurn']>[1]) {
      modes.push(input.permissionMode);
      started();
      await new Promise<void>((resolve) => { release = resolve; });
      return { reply: 'done', model: null, usage: null };
    }
  });
  const settings = (permissionMode: string) => writeFileSync(process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH!, JSON.stringify({ permissionMode }));
  const turn = async (initiator: PermissionActor | undefined, during?: () => void) => {
    const running = new Promise<void>((resolve) => { started = resolve; });
    const result = sendManagerChatMessage(profile.name, 'work', `turn-${modes.length}`, undefined, 'codex', undefined, { initiator });
    await running;
    during?.();
    release();
    return result;
  };

  settings('full-access');
  await turn({ kind: 'device', id: 'phone' });
  await turn(undefined);
  await turn({ kind: 'owner' }, () => {
    settings('supervised');
    notePolicyChange({ kind: 'owner' });
  });
  assert.deepEqual(modes, ['supervised', 'supervised', 'full-access'], 'a non-owner or unattributed turn starts supervised');
  const events = readLog(profile.name, { stateDir: root }).filter((event) => event.type === 'permission/mode');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].type === 'permission/mode' && [events[0].effective, events[0].source, events[0].nativeUntilNextTurn], ['supervised', 'settings', 'codex']);

  // An error inside the policy check asks the human; it never rejects the
  // request without a prompt, and never approves it.
  settings('full-access');
  let decision: string | undefined;
  Object.assign(codex, {
    async runTurn(_conversation: unknown, input: Parameters<ManagerAdapter['runTurn']>[1]) {
      const options = [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }];
      let reads = 0;
      decision = await input.requestPermission!({ title: 'Edit', locations: [], kind: 'edit', get options() {
        if (reads++ === 0) throw new Error('policy failure');
        return options;
      } });
      return { reply: decision, model: null, usage: null };
    }
  });
  t.mock.method(console, 'error', () => {});
  const prompted: string[] = [];
  await sendManagerChatMessage(profile.name, 'work', 'turn-policy-error', undefined, 'codex', undefined, {
    initiator: { kind: 'owner' },
    onPermission: async (event) => {
      prompted.push(event.permissionId);
      await respondManagerChatPermission(profile.name, undefined, event.permissionId, 'reject-once', { kind: 'owner' });
    }
  });
  assert.equal(prompted.length, 1, 'the human was asked');
  assert.equal(decision, 'reject-once');
});
