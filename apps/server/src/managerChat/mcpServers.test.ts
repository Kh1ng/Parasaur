import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deleteMcpServer, listMcpServers, parseResolvedMcpServers, registerMcpSecrets, resolveMcpServers, saveMcpServer } from './mcpServers.js';
import { vibeBackendSpec } from './headlessAdapter.js';
import { redactTextSecrets } from './redactText.js';

function withStore(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'gah-mcp-'));
  const previous = process.env.PARASAUR_MCP_SERVERS_PATH;
  process.env.PARASAUR_MCP_SERVERS_PATH = join(dir, 'mcp-servers.json');
  try { run(dir); } finally {
    if (previous === undefined) delete process.env.PARASAUR_MCP_SERVERS_PATH; else process.env.PARASAUR_MCP_SERVERS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const files = { type: 'stdio' as const, command: 'mcp-files', args: ['--root', '/work'], env: { FILES_TOKEN: 'files-secret-1' } };

test('scope: a global server reaches every project; overrides enable, disable, or replace it per project', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files, projectOverrides: {
    quiet: { mode: 'disable' },
    staging: { mode: 'replace', transport: { type: 'http', url: 'https://staging.example/mcp', headers: { Authorization: 'Bearer staging-secret' } } }
  } });
  saveMcpServer({ name: 'docs', enabled: false, transport: { type: 'http', url: 'https://docs.example/mcp', headers: {} }, projectOverrides: { quiet: { mode: 'enable' } } });

  assert.deepEqual(resolveMcpServers('any', 'claude'), [
    { name: 'files', command: 'mcp-files', args: ['--root', '/work'], env: [{ name: 'FILES_TOKEN', value: 'files-secret-1' }] }
  ]);
  assert.deepEqual(resolveMcpServers('quiet', 'codex'), [{ type: 'http', name: 'docs', url: 'https://docs.example/mcp', headers: [] }]);
  assert.deepEqual(resolveMcpServers('staging', 'claude'), [
    { type: 'http', name: 'files', url: 'https://staging.example/mcp', headers: [{ name: 'Authorization', value: 'Bearer staging-secret' }] }
  ]);
}));

test('per-backend mapping: AGY and unmanaged backends receive nothing; Vibe gets its config-layer shape on stdin', () => withStore(() => {
  saveMcpServer({ name: 'files', enabled: true, transport: files, projectOverrides: {} });
  saveMcpServer({ name: 'docs', enabled: true, transport: { type: 'http', url: 'https://docs.example/mcp', headers: { 'X-Key': 'docs-secret-1' } }, projectOverrides: {} });
  assert.deepEqual(resolveMcpServers('p', 'agy'), []);
  assert.deepEqual(resolveMcpServers('p', 'hermes'), []);
  const [view] = listMcpServers();
  assert.match(view.unsupported.agy ?? '', /AGY print mode/);
  assert.equal(view.unsupported.claude, null);

  const stdin = vibeBackendSpec({ resolveInterpreter: () => '/usr/bin/python3' }).encodeStdin('hello', resolveMcpServers('p', 'vibe'));
  const [header, prompt] = stdin.split('\n');
  assert.equal(prompt, 'hello');
  assert.deepEqual(JSON.parse(header), [
    { name: 'files', transport: 'stdio', command: 'mcp-files', args: ['--root', '/work'], env: { FILES_TOKEN: 'files-secret-1' } },
    { name: 'docs', transport: 'streamable-http', url: 'https://docs.example/mcp', auth: { type: 'static', headers: { 'X-Key': 'docs-secret-1' } } }
  ]);
  assert.equal(vibeBackendSpec({ resolveInterpreter: () => '/usr/bin/python3' }).encodeStdin('hello').split('\n')[0], '[]');
}));

test('secrets: never in the listing or the definitions file, kept on edit by null, dropped with the server, and redacted', () => withStore(dir => {
  saveMcpServer({ name: 'files', enabled: true, transport: files, projectOverrides: {} });
  const listing = JSON.stringify(listMcpServers());
  assert.ok(!listing.includes('files-secret-1'));
  assert.match(listing, /"envKeys":\["FILES_TOKEN"\]/);
  assert.ok(!readFileSync(join(dir, 'mcp-servers.json'), 'utf8').includes('files-secret-1'));

  // Rename while keeping the stored value.
  saveMcpServer({ name: 'workspace', enabled: true, transport: { ...files, env: { FILES_TOKEN: null } }, projectOverrides: {} }, 'files');
  assert.equal(resolveMcpServers('p', 'claude')[0].name, 'workspace');
  assert.deepEqual((resolveMcpServers('p', 'claude')[0] as { env: unknown }).env, [{ name: 'FILES_TOKEN', value: 'files-secret-1' }]);
  assert.throws(() => saveMcpServer({ name: 'other', enabled: true, transport: { ...files, env: { MISSING: null } }, projectOverrides: {} }), /Enter a value for MISSING/);

  registerMcpSecrets();
  assert.equal(redactTextSecrets('token is files-secret-1.'), 'token is [REDACTED:MCP_SECRET].');

  assert.equal(deleteMcpServer('workspace'), true);
  assert.ok(!readFileSync(join(dir, 'mcp-server-secrets.json'), 'utf8').includes('files-secret-1'));
}));

test('a worker accepts only well-formed resolved lists', () => {
  assert.equal(parseResolvedMcpServers(undefined), undefined);
  assert.deepEqual(parseResolvedMcpServers([{ name: 'a', command: 'x', args: [], env: [{ name: 'K', value: 'worker-secret-1' }] }]),
    [{ name: 'a', command: 'x', args: [], env: [{ name: 'K', value: 'worker-secret-1' }] }]);
  assert.equal(redactTextSecrets('worker-secret-1'), '[REDACTED:MCP_SECRET]');
  assert.throws(() => parseResolvedMcpServers([{ type: 'http', name: 'a', url: 'file:///etc/passwd', headers: [] }]));
  assert.throws(() => parseResolvedMcpServers([{ name: '../a', command: 'x', args: [], env: [] }]));
});
