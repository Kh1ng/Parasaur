import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatModeFromSettings, parseProjectPermissions, readSettings, setBackendForProfile } from './settingsStore.js';
import { DEFAULT_BACKEND_ID } from './registry.js';

test('a corrupt settings file is set aside and the conservative defaults apply', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-chat-settings-'));
  const previous = process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
  const path = join(dir, 'manager-chat-settings.json');
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = path;
  const logged = t.mock.method(console, 'error', () => {});
  try {
    const torn = '{"defaultBackend":"hermes","permissionMode":"bypass","profileOverrides":{"gah":';
    writeFileSync(path, torn);
    const settings = readSettings();
    assert.equal(settings.permissionMode, 'supervised');
    assert.equal(settings.defaultBackend, DEFAULT_BACKEND_ID);
    assert.deepEqual(settings.profileOverrides, {});
    assert.equal(logged.mock.callCount(), 1);
    const preserved = readdirSync(dir).filter(name => name.startsWith('manager-chat-settings.json.corrupt-'));
    assert.equal(preserved.length, 1);
    assert.equal(readFileSync(join(dir, preserved[0]!), 'utf8'), torn, 'the corrupt file is kept for recovery');

    setBackendForProfile('gah', 'hermes');
    assert.equal(readSettings().profileOverrides.gah, 'hermes');
    assert.equal(logged.mock.callCount(), 1, 'a repaired file is not reported again');
    assert.deepEqual(readdirSync(dir).sort(), [preserved[0], 'manager-chat-settings.json', 'manager-chat-settings.json.present'].sort(), 'no temporary file is left behind');
  } finally {
    if (previous === undefined) delete process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
    else process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

// PR #1759 review: unavailable policy must never let a stored chat mode
// escape the ceiling it was capped by.
test('unreadable or malformed policy resolves every chat to supervised until the owner saves it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-chat-policy-'));
  const previous = process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
  const path = join(dir, 'manager-chat-settings.json');
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = path;
  t.mock.method(console, 'error', () => {});
  const mode = () => chatModeFromSettings(readSettings(), 'gah', 'full-access');
  try {
    writeFileSync(path, JSON.stringify({ permissionMode: 'full-access', projectPermissions: { gah: { ceiling: 'supervised' } } }));
    assert.equal(mode(), 'supervised', 'the ceiling caps a stored full-access chat');
    for (const broken of ['{"permissionMode":"full-access","projectPermissions":{"gah":', JSON.stringify({ permissionMode: 'full-access', projectPermissions: [] }),
      JSON.stringify({ permissionMode: 'full-access', projectPermissions: JSON.parse('{"__proto__":{"ceiling":"auto"}}') })]) {
      writeFileSync(path, broken);
      assert.equal(mode(), 'supervised', broken);
      assert.equal(mode(), 'supervised', `still supervised after the file was set aside: ${broken}`);
      setBackendForProfile('gah', 'codex');
      assert.equal(mode(), 'supervised', 'an unrelated write keeps the policy unavailable');
      assert.equal(readSettings().policyUnavailable, true);
    }
    if (process.getuid?.() !== 0) {
      writeFileSync(path, JSON.stringify({ permissionMode: 'full-access' }));
      chmodSync(path, 0);
      try { assert.equal(mode(), 'supervised', 'an unreadable file'); } finally { chmodSync(path, 0o600); }
    }
  } finally {
    if (previous === undefined) delete process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
    else process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one malformed project entry fails closed on its own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-chat-policy-entry-'));
  const previous = process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(dir, 'settings.json');
  try {
    writeFileSync(process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH, JSON.stringify({ permissionMode: 'full-access', projectPermissions: { bad: 'auto', good: { ceiling: 'auto-edits' } } }));
    const settings = readSettings();
    assert.equal(settings.policyUnavailable, undefined);
    assert.equal(chatModeFromSettings(settings, 'bad', 'full-access'), 'supervised');
    assert.equal(chatModeFromSettings(settings, 'good', 'full-access'), 'auto-edits');
    assert.equal(chatModeFromSettings(settings, 'other', null), 'full-access');
    assert.equal(chatModeFromSettings(settings, 'constructor', null), 'full-access', 'inherited object keys are not projects');
    assert.equal(parseProjectPermissions(JSON.parse('{"__proto__":{}}')), null, 'a __proto__ project key is rejected');
  } finally {
    if (previous === undefined) delete process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
    else process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

// PR #1759 re-check: three more states that resolved open.
test('a non-object file, a deleted file, and an unknown project default resolve to supervised', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-chat-policy-open-'));
  const previous = process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
  const path = join(dir, 'manager-chat-settings.json');
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = path;
  t.mock.method(console, 'error', () => {});
  try {
    for (const body of ['[]', '"x"', '5', 'true']) {
      writeFileSync(path, body);
      assert.equal(chatModeFromSettings(readSettings(), 'p', 'full-access'), 'supervised', body);
      rmSync(path, { force: true });
      for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
    }
    assert.equal(chatModeFromSettings(readSettings(), 'p', 'full-access'), 'full-access', 'a fresh install has no policy to lose');
    setBackendForProfile('p', 'codex');
    rmSync(path);
    assert.equal(chatModeFromSettings(readSettings(), 'p', 'full-access'), 'supervised', 'a settings file that existed and is now missing');
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
    writeFileSync(path, JSON.stringify({ permissionMode: 'full-access', projectPermissions: { p: { default: 'supervized', ceiling: 'full-access' } } }));
    assert.equal(chatModeFromSettings(readSettings(), 'p', null), 'supervised', 'an unknown default');
    assert.equal(chatModeFromSettings(readSettings(), 'p', 'full-access'), 'supervised', 'an unknown value caps the whole entry');
  } finally {
    if (previous === undefined) delete process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
    else process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
