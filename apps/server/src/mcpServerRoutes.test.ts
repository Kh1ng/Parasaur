import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import type { McpDetectedServer, McpServersSummary } from '@git-agent-harness/contracts';
import { authMiddleware } from './authMiddleware.js';
import { DeviceAccess, DEVICE_COOKIE } from './deviceAccess.js';
import { mutationSafety } from './mutationSafety.js';
import { detectAgentMcpServers, detectedView, mcpServersRouter, type Detection } from './mcpServerRoutes.js';
import { deleteMcpServer, listMcpServers } from './managerChat/mcpServers.js';

test('MCP server routes are owner-only, audited, bound to the reviewed import, and never return or log secret values', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'gah-mcp-http-'));
  const previous = process.env.PARASAUR_MCP_SERVERS_PATH;
  process.env.PARASAUR_MCP_SERVERS_PATH = join(directory, 'mcp-servers.json');
  const access = new DeviceAccess(join(directory, 'devices.json'));
  const app = express();
  app.locals.deviceAccess = access;
  app.use(express.json(), rateLimit({ windowMs: 60_000, limit: 200, validate: false }), authMiddleware);
  const detection: Detection = { unavailable: [], servers: [{
    agent: 'codex', name: 'github', enabled: false, notes: ['Not imported: a bearer token read from an environment variable.'],
    transport: { type: 'stdio', command: 'gh-mcp', args: [{ value: '--stdio', secret: false }], env: [{ name: 'GITHUB_TOKEN', value: 'detected-secret-1', secret: true }], cwd: '/srv/gh' }
  }] };
  app.use('/api/mcp-servers', mcpServersRouter(mutationSafety('test-node', join(directory, 'mutations')), async () => detection));
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const endpoint = `${origin}/api/mcp-servers`;
  let key = 0;
  const send = (method: string, path: string, body?: object, extra: Record<string, string> = {}) => fetch(`${endpoint}${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `mcp-test-operation-${++key}`, ...extra },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const logged: string[] = [];
  const restore = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    const definition = { name: 'files', enabled: true, projectOverrides: [], transport: { type: 'stdio', command: 'mcp-files',
      args: [{ value: '--api-key=route-arg-secret', secret: true }], env: [{ name: 'FILES_TOKEN', value: 'route-secret-1', secret: true }] } };
    const created = await send('POST', '', definition);
    assert.equal(created.status, 201);
    const createdText = await created.text();
    assert.ok(!createdText.includes('route-secret-1') && !createdText.includes('route-arg-secret'));
    assert.match(createdText, /FILES_TOKEN/);

    // A paired device can neither read nor change anything here.
    const offer = access.create({ id: 'test-node', name: 'Fixture', origin });
    const paired = access.redeem(offer.code, 'test-node', origin, 'Phone');
    const device = { Origin: origin, Cookie: `${DEVICE_COOKIE}=${paired.token}` };
    assert.equal((await send('GET', '', undefined, device)).status, 403);
    assert.equal((await send('GET', '/detected', undefined, device)).status, 403);
    assert.equal((await send('POST', '', { ...definition, name: 'evil' }, device)).status, 403);
    assert.equal((await send('PUT', '/files', definition, device)).status, 403);
    assert.equal((await send('DELETE', '/files', undefined, device)).status, 403);
    assert.equal((await send('POST', '/import', { agent: 'codex', name: 'github', digest: 'x' }, device)).status, 403);

    // Validation runs before any write.
    assert.equal((await send('POST', '', { ...definition, name: 'bad name' })).status, 400);
    assert.equal((await send('POST', '', { ...definition, name: 'web', transport: { type: 'http', url: 'https://u:p@h.example/mcp', headers: [] } })).status, 400);

    // Detection shows non-secret values and notes; import must name the reviewed definition.
    const detected = await (await send('GET', '/detected')).text();
    assert.ok(!detected.includes('detected-secret-1'));
    const [reviewed] = (JSON.parse(detected) as { servers: McpDetectedServer[] }).servers;
    assert.deepEqual(reviewed.notes, detection.servers[0].notes);
    assert.equal((await send('POST', '/import', { agent: 'codex', name: 'github', digest: 'stale' })).status, 409);
    const imported = await send('POST', '/import', { agent: 'codex', name: 'github', digest: reviewed.digest });
    assert.equal(imported.status, 201);
    const importedText = await imported.text();
    assert.ok(!importedText.includes('detected-secret-1'));
    const github = (JSON.parse(importedText) as McpServersSummary).servers.find(entry => entry.name === 'github');
    assert.equal(github?.enabled, false, 'imports are disabled until the owner enables them');
    assert.deepEqual(github?.transport.type === 'stdio' && github.transport.cwd, '/srv/gh');
    // A changed agent definition is refused even with the old digest.
    detection.servers[0] = { ...detection.servers[0], name: 'github2' };
    assert.equal((await send('POST', '/import', { agent: 'codex', name: 'github2', digest: reviewed.digest })).status, 409);

    assert.equal((await send('DELETE', '/files')).status, 200);
    const audit = readFileSync(join(directory, 'mutations', 'audit.jsonl'), 'utf8');
    assert.match(audit, /"operation":"mcp_server.configure".*"result":"completed"/);
    assert.match(audit, /"actor":"device:[^"]+","operation":"mcp_server.configure"[^\n]*"reason":"owner_required"/);
    for (const secret of ['route-secret-1', 'route-arg-secret', 'detected-secret-1']) {
      assert.ok(!audit.includes(secret));
      assert.ok(!logged.join('\n').includes(secret));
    }
  } finally {
    [console.log, console.warn, console.error] = restore;
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const entry of listMcpServers()) deleteMcpServer(entry.name);
    if (previous === undefined) delete process.env.PARASAUR_MCP_SERVERS_PATH; else process.env.PARASAUR_MCP_SERVERS_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('detection treats long arguments and URL query values as secret, and shows the working directory it would import', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gah-mcp-detect-'));
  try {
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: {
      gh: { command: 'npx', args: ['-y', '--api-key=detected-arg-secret'], env: { GITHUB_TOKEN: 'detected-env-secret', DEBUG: '1' }, cwd: '/srv/gh' },
      web: { type: 'http', url: 'https://mcp.example/mcp?key=detected-query-secret' }
    } }));
    const detection = await detectAgentMcpServers(home, { CLAUDE_CONFIG_DIR: home });
    const claude = detection.servers.filter(server => server.agent === 'claude');
    const gh = claude.find(server => server.name === 'gh')!;
    assert.deepEqual(gh.transport.type === 'stdio' && gh.transport.args, [{ value: '-y', secret: false }, { value: '--api-key=detected-arg-secret', secret: true }]);
    assert.deepEqual(gh.transport.type === 'stdio' && gh.transport.env.map(entry => [entry.name, entry.secret]), [['GITHUB_TOKEN', true], ['DEBUG', false]]);
    const card = JSON.stringify(claude.map(server => detectedView(server)));
    for (const secret of ['detected-arg-secret', 'detected-env-secret', 'detected-query-secret']) assert.ok(!card.includes(secret), secret);
    assert.match(card, /"cwd":"\/srv\/gh"/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
