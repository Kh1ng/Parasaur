import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProfileSummary } from '@git-agent-harness/contracts';
import { RegistryService } from './registryService.js';
import { configureChatRouting } from './chatRouting.js';
import { enqueueManagerWake, notePolicyChange, respondManagerChatPermission, sendManagerChatMessage, setSessionLogOptions, steerManagerChatTurn } from './managerChat/ManagerChatManager.js';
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

  // A wake runs with the authority of whoever asked for it, and a non-owner
  // cannot steer an owner's turn that runs above supervised.
  settings('full-access');
  const woken = new Promise<void>((resolve) => { started = resolve; });
  enqueueManagerWake(profile.name, 'codex', 'wake work', { kind: 'device', id: 'phone' });
  await woken;
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(modes.at(-1), 'supervised', 'a wake requested by a paired device runs supervised');
  const steered: string[] = [];
  Object.assign(codex, { steerTurn: async (_key: string, text: string) => { steered.push(text); return { outcome: 'injected' as const }; } });
  await turn({ kind: 'owner' }, () => {
    void steerManagerChatTurn(profile.name, 'device steer', undefined, { kind: 'device', id: 'phone' }).catch((error: Error) => steered.push(`refused: ${error.message}`));
    void steerManagerChatTurn(profile.name, 'owner steer', undefined, { kind: 'owner' });
  });
  assert.equal(modes.at(-1), 'full-access');
  assert.ok(steered.includes('owner steer'));
  assert.match(steered.find((text) => text.startsWith('refused')) ?? '', /owner/, 'a device cannot steer a full access owner turn');

  // An error inside the policy check asks the human; it never rejects the
  // request without a prompt, and never approves it.
  settings('full-access');
  let decision: string | undefined;
  Object.assign(codex, {
    async runTurn(_conversation: unknown, input: Parameters<ManagerAdapter['runTurn']>[1]) {
      // The second read of the first option's kind is the classifier's.
      let reads = 0;
      const allow = { optionId: 'allow-once', name: 'Allow', get kind() {
        if (reads++ === 1) throw new Error('policy failure');
        return 'allow_once';
      } };
      decision = await input.requestPermission!({ title: 'Edit', locations: [], kind: 'edit', options: [allow, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] });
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
