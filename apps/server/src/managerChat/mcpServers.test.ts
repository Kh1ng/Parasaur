import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { McpServerInput } from '@git-agent-harness/contracts';
import { deleteMcpServer, listMcpServers, mcpStorePath, parseResolvedMcpServers, resolveMcpServers, saveMcpServer } from './mcpServers.js';
import { vibeBackendSpec } from './headlessAdapter.js';
import { redactTextSecrets, redactTurnStreams } from './redactText.js';

function withStore(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'gah-mcp-'));
  const previous = process.env.PARASAUR_MCP_SERVERS_PATH;
  process.env.PARASAUR_MCP_SERVERS_PATH = join(dir, 'mcp-servers.json');
  try { run(dir); } finally {
    process.env.PARASAUR_MCP_SERVERS_PATH = join(dir, 'mcp-servers.json');
    deleteAll();
    if (previous === undefined) delete process.env.PARASAUR_MCP_SERVERS_PATH; else process.env.PARASAUR_MCP_SERVERS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}
async function withStoreAsync(run: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'gah-mcp-'));
  const previous = process.env.PARASAUR_MCP_SERVERS_PATH;
  process.env.PARASAUR_MCP_SERVERS_PATH = join(dir, 'mcp-servers.json');
  try { await run(); } finally {
    deleteAll();
    if (previous === undefined) delete process.env.PARASAUR_MCP_SERVERS_PATH; else process.env.PARASAUR_MCP_SERVERS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}
// Clears the redaction set a test built, so tests stay independent.
function deleteAll() { try { for (const server of listMcpServers()) deleteMcpServer(server.name); } catch { /* no store */ } }

const owner = { ownerInitiated: true, link: 'local' as const };
const files = (token = 'files-secret-1'): McpServerInput['transport'] => ({
  type: 'stdio', command: 'mcp-files', args: [{ value: '--root', secret: false }, { value: '/work', secret: false }],
  env: [{ name: 'FILES_TOKEN', value: token, secret: true }, { name: 'NODE_ENV', value: 'production', secret: false }]
});
const plain = (name: string, enabled = true, projectOverrides: McpServerInput['projectOverrides'] = []): McpServerInput =>
  ({ name, enabled, transport: { type: 'stdio', command: `mcp-${name}`, args: [], env: [] }, projectOverrides });

test('scope: a global server reaches every project; overrides enable, disable, or replace it per project', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [
    { profile: 'quiet', mode: 'disable' },
    { profile: 'staging', mode: 'replace', transport: { type: 'http', url: 'https://staging.example/mcp', headers: [{ name: 'Authorization', value: 'Bearer staging-secret', secret: true }] } }
  ] });
  saveMcpServer(plain('docs', false, [{ profile: 'quiet', mode: 'enable' }]));

  assert.deepEqual(resolveMcpServers('any', 'claude', owner).servers, [{ name: 'files', command: 'mcp-files', args: ['--root', '/work'],
    env: [{ name: 'FILES_TOKEN', value: 'files-secret-1' }, { name: 'NODE_ENV', value: 'production' }] }]);
  assert.deepEqual(resolveMcpServers('quiet', 'codex', owner).servers.map(server => server.name), ['docs']);
  assert.deepEqual(resolveMcpServers('staging', 'claude', owner).servers, [
    { type: 'http', name: 'files', url: 'https://staging.example/mcp', headers: [{ name: 'Authorization', value: 'Bearer staging-secret' }] }
  ]);
}));

test('stored stdio arguments follow their explicit original slots after deleting and reordering rows', () => withStore(() => {
  function save(args: unknown[], previousName?: string) {
    return saveMcpServer({ name: 'args', enabled: true, transport: { type: 'stdio', command: 'mcp-args', args, env: [] } }, previousName);
  }
  const keep = (previousIndex: number) => ({ value: null, secret: true, previousIndex });
  save([
    { value: 'deleted-secret', secret: true },
    { value: '--flag', secret: false },
    { value: 'second-secret', secret: true },
    { value: 'third-secret', secret: true }
  ]);
  assert.throws(() => save([{ value: null, secret: true }], 'args'), /Enter a value for argument 1/);
  for (const badIndex of [-1, 0.5, 1, 4, '2']) {
    assert.throws(() => save([{ ...keep(2), previousIndex: badIndex }], 'args'), /Enter a value for argument 1/);
  }
  assert.throws(() => save([keep(2), keep(2)], 'args'), /original argument/);
  save([keep(3), keep(2)], 'args');
  assert.deepEqual(resolveMcpServers('p', 'claude', owner).servers[0], {
    name: 'args', command: 'mcp-args', args: ['third-secret', 'second-secret'], env: []
  });
}));

test('prototype names: a profile named like an Object member gets no disabled server, and reserved names are refused', () => withStore(dir => {
  saveMcpServer(plain('off', false));
  for (const profile of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) assert.deepEqual(resolveMcpServers(profile, 'claude', owner).servers, []);
  for (const name of ['__proto__', 'constructor', 'prototype']) assert.throws(() => saveMcpServer(plain(name)), /letters, digits/);
  assert.throws(() => saveMcpServer(plain('x', true, [{ profile: '__proto__', mode: 'enable' }])), /distinct valid project/);
  assert.throws(() => saveMcpServer({ ...plain('y'), transport: { type: 'stdio', command: 'c', args: [], env: [{ name: 'constructor', value: null, secret: true }] } }), /distinct valid name/);
  assert.ok(!readFileSync(join(dir, 'mcp-servers.json'), 'utf8').includes('__proto__'));
}));

test('delivery rule: only owner-started turns get servers, and a plain-HTTP or credential-less worker link gets no secrets', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  saveMcpServer(plain('docs'));
  assert.deepEqual(resolveMcpServers('p', 'claude', { ownerInitiated: false, link: 'local' }), { servers: [], secrets: [] });
  assert.deepEqual(resolveMcpServers('p', 'claude', { ownerInitiated: true, link: 'plaintext' }).servers.map(s => s.name), ['docs']);
  assert.deepEqual(resolveMcpServers('p', 'claude', { ownerInitiated: true, link: 'unauthenticated' }).servers, []);
  const encrypted = resolveMcpServers('p', 'claude', { ownerInitiated: true, link: 'encrypted' });
  assert.deepEqual(encrypted.servers.map(s => s.name), ['files', 'docs']);
  // Only the marked secret is sent for the worker's redaction, never NODE_ENV.
  assert.deepEqual(encrypted.secrets, ['files-secret-1']);
}));

test('per-backend mapping: AGY and unmanaged backends get nothing (one warning), Vibe never gets secrets, ACP never gets a cwd', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  saveMcpServer({ name: 'docs', enabled: true, transport: { type: 'http', url: 'https://docs.example/mcp', headers: [{ name: 'X-Mode', value: 'read', secret: false }] }, projectOverrides: [] });
  saveMcpServer({ name: 'tree', enabled: true, transport: { type: 'stdio', command: 'mcp-tree', args: [], env: [], cwd: '/srv/tree' }, projectOverrides: [] });
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    for (let turn = 0; turn < 3; turn++) {
      assert.deepEqual(resolveMcpServers('p', 'agy', owner).servers, []);
      assert.deepEqual(resolveMcpServers('p', 'hermes', owner).servers, []);
    }
  } finally { console.warn = warn; }
  assert.equal(warnings.filter(line => line.includes('hermes')).length, 1);
  assert.ok(warnings.some(line => line.includes('only Claude, Codex and Vibe do')), 'AGY is not listed as supported');
  assert.equal(warnings.filter(line => line.includes('agy did not receive MCP server files')).length, 1);

  assert.deepEqual(resolveMcpServers('p', 'claude', owner).servers.map(s => s.name), ['files', 'docs']);
  const views = Object.fromEntries(listMcpServers().map(view => [view.name, view]));
  assert.match(views.files.unsupported.vibe ?? '', /shell tools inherit/);
  assert.match(views.files.unsupported.agy ?? '', /AGY print mode/);
  assert.equal(views.files.unsupported.claude, null);
  assert.match(views.tree.unsupported.codex ?? '', /working directory/);

  const vibe = vibeBackendSpec({ resolveInterpreter: () => '/usr/bin/python3' });
  const [header, prompt] = vibe.encodeStdin('hello', resolveMcpServers('p', 'vibe', owner).servers).split('\n');
  assert.equal(prompt, 'hello');
  assert.deepEqual(JSON.parse(header), [
    { name: 'docs', transport: 'streamable-http', url: 'https://docs.example/mcp', auth: { type: 'static', headers: { 'X-Mode': 'read' } } },
    { name: 'tree', transport: 'stdio', command: 'mcp-tree', args: [], env: {}, cwd: '/srv/tree' }
  ]);
  assert.equal(vibe.encodeStdin('hello').split('\n')[0], '[]');
}));

test('Vibe isolation: a shell tool started by the Vibe process sees no managed secret', { skip: spawnSync('python3', ['--version']).status !== 0 }, () => withStore(dir => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  saveMcpServer({ name: 'docs', enabled: true, transport: { type: 'http', url: 'https://docs.example/mcp?key=query-secret-1', headers: [] }, projectOverrides: [] });
  saveMcpServer(plain('safe'));
  // A stand-in for vibe.cli.entrypoint that starts a shell tool, as Vibe does.
  const fake = join(dir, 'fake', 'vibe', 'cli');
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(dir, 'fake', 'vibe', '__init__.py'), '');
  writeFileSync(join(dir, 'fake', 'vibe', 'cli', '__init__.py'), '');
  writeFileSync(join(fake, 'entrypoint.py'), 'import subprocess, sys\ndef main():\n    sys.stdout.write(subprocess.run(["env"], capture_output=True, text=True).stdout)\n    return 0\n');
  const vibe = vibeBackendSpec({ resolveInterpreter: () => 'python3' });
  const [interpreter, ...args] = vibe.turnArgs();
  const child = spawnSync(interpreter, args, {
    input: vibe.encodeStdin('hello', resolveMcpServers('p', 'vibe', owner).servers),
    env: { PATH: process.env.PATH, PYTHONPATH: join(dir, 'fake') }, encoding: 'utf8'
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /mcp-safe/, 'the secret-free server reached Vibe');
  for (const secret of ['files-secret-1', 'query-secret-1']) assert.ok(!child.stdout.includes(secret), `${secret} reached a Vibe shell tool`);
}));

test('store: one private file outside the checkout; views never carry a secret value', () => withStore(dir => {
  const previous = process.env.PARASAUR_MCP_SERVERS_PATH;
  delete process.env.PARASAUR_MCP_SERVERS_PATH;
  assert.equal(mcpStorePath(), join(homedir(), '.config/gah/mcp-servers.json'));
  process.env.PARASAUR_MCP_SERVERS_PATH = previous;

  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  saveMcpServer({ name: 'docs', enabled: true, transport: { type: 'http', url: 'https://docs.example/mcp?key=query-secret-1', headers: [{ name: 'X-Key', value: 'header-secret-1', secret: true }] }, projectOverrides: [] });
  assert.deepEqual(readdirSync(dir), ['mcp-servers.json']);
  assert.equal(statSync(join(dir, 'mcp-servers.json')).mode & 0o777, 0o600);
  const listing = JSON.stringify(listMcpServers());
  for (const secret of ['files-secret-1', 'query-secret-1', 'header-secret-1']) assert.ok(!listing.includes(secret));
  assert.match(listing, /"name":"NODE_ENV","value":"production","secret":false/);
  assert.match(listing, /docs\.example\/mcp\?key=%E2%80%A2%E2%80%A2%E2%80%A2/);
}));

test('edits: null keeps a secret only for the same command or URL; URLs are http(s) without userinfo; secrets need 8 characters', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  const keep = { ...files(), env: [{ name: 'FILES_TOKEN', value: null, secret: true }] } as McpServerInput['transport'];
  saveMcpServer({ name: 'workspace', enabled: true, transport: keep, projectOverrides: [] }, 'files');
  assert.deepEqual((resolveMcpServers('p', 'claude', owner).servers[0] as { env: unknown }).env, [{ name: 'FILES_TOKEN', value: 'files-secret-1' }]);
  assert.throws(() => saveMcpServer({ name: 'workspace', enabled: true, transport: { ...keep, command: 'other-mcp' } as McpServerInput['transport'], projectOverrides: [] }, 'workspace'), /command or URL changed/);
  assert.throws(() => saveMcpServer({ name: 'n', enabled: true, transport: { ...keep, env: [{ name: 'MISSING', value: null, secret: true }] } as McpServerInput['transport'], projectOverrides: [] }), /Enter a value for MISSING/);
  assert.throws(() => saveMcpServer({ name: 'n', enabled: true, transport: files('short'), projectOverrides: [] }), /at least 8 characters/);
  assert.throws(() => saveMcpServer({ name: 'web', enabled: true, transport: { type: 'http', url: 'https://host.example/mcp?v=1', headers: [] }, projectOverrides: [] }), /query values are treated as secrets/);
  for (const url of ['https://user:pass@host.example/mcp', 'file:///etc/passwd', 'ftp://host.example/mcp']) {
    assert.throws(() => saveMcpServer({ name: 'web', enabled: true, transport: { type: 'http', url, headers: [] }, projectOverrides: [] }), /http or https URL/);
  }
  saveMcpServer({ name: 'web', enabled: true, transport: { type: 'http', url: 'https://host.example/mcp?key=query-secret-1', headers: [] }, projectOverrides: [] });
  saveMcpServer({ name: 'web', enabled: false, transport: { type: 'http', url: null, headers: [] }, projectOverrides: [] }, 'web');
  assert.equal(resolveMcpServers('p', 'claude', { ...owner }).servers.length, 1, 'disabled web is not delivered');
  saveMcpServer({ name: 'web', enabled: true, transport: { type: 'http', url: null, headers: [] }, projectOverrides: [] }, 'web');
  assert.ok(resolveMcpServers('p', 'claude', owner).servers.some(server => 'url' in server && server.url === 'https://host.example/mcp?key=query-secret-1'));
}));

test('redaction: only marked secrets and URL query values, rebuilt on every change; ordinary values never touch text', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  saveMcpServer({ name: 'flags', enabled: true, transport: { type: 'stdio', command: 'mcp-flags', args: [{ value: '--token=arg-secret-1', secret: true }], env: [{ name: 'DEBUG', value: 'true', secret: false }] }, projectOverrides: [] });
  saveMcpServer({ name: 'web', enabled: true, transport: { type: 'http', url: 'https://host.example/mcp?key=query-secret-1', headers: [] }, projectOverrides: [] });
  assert.equal(redactTextSecrets('fix: deploy to production when flag is true'), 'fix: deploy to production when flag is true');
  assert.equal(redactTextSecrets('embedded:xfiles-secret-1y'), 'embedded:x[REDACTED:MCP_SECRET]y');
  assert.ok(!redactTextSecrets('--token=arg-secret-1 query-secret-1').includes('secret-1'));
  deleteMcpServer('files');
  assert.equal(redactTextSecrets('files-secret-1'), 'files-secret-1', 'a removed secret is no longer in the set');
}));

const tool = (text: string) => ({ toolCallId: 'call-1', name: text, title: text, kind: text, summary: text, locations: [text] });

test('chat streams: secrets are replaced in chunks (even split), tool output, every tool and permission display field, and the reply', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  const emitted: string[] = [];
  const tools: string[] = [];
  const turn = redactTurnStreams({
    onChunk: text => emitted.push(text),
    onToolResult: (name, text) => tools.push(`${name}:${text}`),
    onToolCall: (call: ReturnType<typeof tool>) => tools.push(JSON.stringify(call))
  });
  for (const chunk of ['token is fil', 'es-sec', 'ret-1 and ', 'short abc ', 'end files-secret-1']) turn.streams.onChunk(chunk);
  turn.streams.onToolResult('files-secret-1', 'FILES_TOKEN=files-secret-1');
  turn.streams.onToolCall?.(tool('echo files-secret-1'));
  const permission = turn.permission({ title: 'run files-secret-1?', locations: ['/tmp/files-secret-1'], options: [{ optionId: 'allow', name: 'Allow files-secret-1', kind: 'allow_once' }] });
  const result = turn.finish({ reply: 'reply files-secret-1', model: null });
  assert.equal(emitted.join(''), 'token is [REDACTED:MCP_SECRET] and short abc end [REDACTED:MCP_SECRET]');
  assert.ok(emitted.every(chunk => !chunk.includes('files-secret')), 'no emitted chunk carries a prefix of the secret alone');
  assert.ok(tools.every(line => !line.includes('files-secret-1')), tools.join('\n'));
  assert.match(tools[1], /"toolCallId":"call-1"/, 'protocol ids are left alone');
  assert.ok(!JSON.stringify(permission).includes('files-secret-1'));
  assert.equal(permission.options[0].optionId, 'allow');
  assert.equal(result.reply, 'reply [REDACTED:MCP_SECRET]');
}));

test('rotation: a turn keeps redacting the value it started with until it ends, even after the store drops it', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files('old-secret-value'), projectOverrides: [] });
  const emitted: string[] = [];
  const turn = redactTurnStreams({ onChunk: text => emitted.push(text), onToolResult: () => {} });
  turn.streams.onChunk('first ');
  // The owner rotates the credential while the turn is still running.
  saveMcpServer({ name: 'files', enabled: true, transport: files('new-secret-value'), projectOverrides: [] }, 'files');
  turn.streams.onChunk('old-secret-value then ');
  assert.equal(redactTextSecrets('old-secret-value'), '[REDACTED:MCP_SECRET]', 'still registered while a turn that knew it runs');
  turn.finish({ reply: '' });
  assert.equal(emitted.join(''), 'first [REDACTED:MCP_SECRET] then ');
  assert.equal(redactTextSecrets('old-secret-value'), 'old-secret-value', 'released once no live turn could print it');
  assert.equal(redactTextSecrets('new-secret-value'), '[REDACTED:MCP_SECRET]');
}));

test('held text keeps event order, is masked at a boundary or deadline, and the rest of that secret is still dropped', async () => withStoreAsync(async () => {
  saveMcpServer({ name: 'files', enabled: true, transport: files(), projectOverrides: [] });
  const events: string[] = [];
  const turn = redactTurnStreams({ onChunk: text => events.push(`text:${text}`), onToolResult: (_name, text) => events.push(`tool:${text}`) });
  turn.streams.onChunk('before files-sec');
  turn.streams.onToolResult('shell', 'done');
  turn.streams.onChunk('ret');
  await new Promise(resolve => setTimeout(resolve, 300));
  turn.streams.onChunk('-1 after');
  assert.deepEqual(events, ['text:before ', 'text:[REDACTED:MCP_SECRET]', 'tool:done', 'text: after']);
  // A held tail with nothing after it is released (masked) within the deadline.
  turn.streams.onChunk(' and file');
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(events.at(-1), 'text:[REDACTED:MCP_SECRET]');
  // Failure ends the stream, so the incomplete tail is ordinary text.
  turn.streams.onChunk(' x files-');
  assert.throws(() => turn.fail(new Error('boom files-secret-1')), /boom \[REDACTED:MCP_SECRET\]/);
  assert.equal(events.at(-1), 'text:files-');
}));

test('short prose tails survive a pause, a tool call, and turn end', async () => {
  const events: string[] = [];
  const turn = redactTurnStreams({
    onChunk: text => events.push(text),
    onToolResult: () => {},
    onToolCall: () => events.push('<tool>')
  }, ['files-secret-1']);
  try {
    turn.streams.onChunk('if');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(events.join(''), 'if');
    turn.streams.onChunk(' you are in wifi');
    turn.streams.onToolCall?.(tool('call'));
    assert.equal(events.join(''), 'if you are in wifi<tool>');
    turn.streams.onChunk(' and looking for the file');
    turn.finish({ reply: '' });
    assert.equal(events.join(''), 'if you are in wifi<tool> and looking for the file');
  } finally { turn.finish({ reply: '' }); }
});

test('a secret split at a one-character pause and a two-character tool boundary stays redacted', async () => {
  const chunks: string[] = [];
  const turn = redactTurnStreams({
    onChunk: text => chunks.push(text),
    onToolResult: () => {},
    onToolCall: () => {}
  }, ['files-secret-1']);
  try {
    turn.streams.onChunk('f');
    await new Promise(resolve => setTimeout(resolve, 300));
    turn.streams.onChunk('il');
    turn.streams.onChunk('es-secret-1 fi');
    turn.streams.onToolCall?.(tool('call'));
    turn.streams.onChunk('les-secret-1!');
    turn.finish({ reply: '' });
    assert.equal(chunks.join(''), 'f[REDACTED:MCP_SECRET] fi[REDACTED:MCP_SECRET]!');
  } finally { turn.finish({ reply: '' }); }
});

test('a malformed store entry is skipped with one warning; the rest still resolve', () => withStore(dir => {
  saveMcpServer(plain('good'));
  const stored = JSON.parse(readFileSync(join(dir, 'mcp-servers.json'), 'utf8'));
  stored.servers.push({ name: 'bad', enabled: true, transport: { type: 'stdio', command: 'x' } });
  writeFileSync(join(dir, 'mcp-servers.json'), JSON.stringify(stored));
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    for (let turn = 0; turn < 3; turn++) assert.deepEqual(resolveMcpServers('p', 'claude', owner).servers.map(s => s.name), ['good']);
  } finally { console.warn = warn; }
  assert.equal(warnings.filter(line => line.includes('malformed')).length, 1);
}));

test('a worker accepts only lists valid under central\'s own rules, and parsing registers nothing', () => {
  assert.equal(parseResolvedMcpServers(undefined, []), undefined);
  assert.deepEqual(parseResolvedMcpServers([{ name: 'a', command: 'x', args: ['-v'], env: [{ name: 'K', value: 'worker-secret-1' }] }], ['worker-secret-1']),
    { servers: [{ name: 'a', command: 'x', args: ['-v'], env: [{ name: 'K', value: 'worker-secret-1' }] }], secrets: ['worker-secret-1'] });
  assert.equal(redactTextSecrets('worker-secret-1'), 'worker-secret-1', 'validation alone never changes redaction state');
  for (const bad of [
    [{ type: 'http', name: 'a', url: 'file:///etc/passwd', headers: [] }],
    [{ type: 'http', name: 'a', url: 'https://u:p@h.example/', headers: [] }],
    [{ name: '../a', command: 'x', args: [], env: [] }],
    [{ name: '__proto__', command: 'x', args: [], env: [] }],
    [{ name: 'a', command: 'x', args: ['line\nbreak'], env: [] }],
    [{ name: 'a', command: 'x', args: ['esc\x1b'], env: [] }],
    [{ name: 'a', command: 'x', args: [], env: [] }, { name: 'a', command: 'y', args: [], env: [] }],
    [{ name: 'a', command: 'x', args: [], env: [{ name: 'K', value: 'v' }, { name: 'K', value: 'w' }] }]
  ]) assert.throws(() => parseResolvedMcpServers(bad, []), JSON.stringify(bad));
});

test('steering or approving a turn with managed MCP servers needs the owner; declining does not', async () => {
  const { assertManagedTurnCaller } = await import('./ManagerChatManager.js');
  const managed = { managedMcp: true };
  assert.throws(() => assertManagedTurnCaller(managed, { owner: false }), /Only the owner/);
  assert.throws(() => assertManagedTurnCaller(managed, { owner: false }, 'allow-once'), /Only the owner/);
  assert.doesNotThrow(() => assertManagedTurnCaller(managed, { owner: false }, 'cancelled'));
  assert.doesNotThrow(() => assertManagedTurnCaller(managed, { owner: true }, 'allow-once'));
  assert.doesNotThrow(() => assertManagedTurnCaller({ managedMcp: false }, { owner: false }, 'allow-once'));
});
