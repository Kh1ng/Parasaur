import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { authMiddleware } from './authMiddleware.js';
import { DeviceAccess, DEVICE_COOKIE } from './deviceAccess.js';
import { mutationSafety } from './mutationSafety.js';
import { mcpServersRouter, type Detection } from './mcpServerRoutes.js';

test('MCP server changes are owner-only, audited, and never return or log secret values', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'gah-mcp-http-'));
  const previous = process.env.PARASAUR_MCP_SERVERS_PATH;
  process.env.PARASAUR_MCP_SERVERS_PATH = join(directory, 'mcp-servers.json');
  const access = new DeviceAccess(join(directory, 'devices.json'));
  const app = express();
  app.locals.deviceAccess = access;
  app.use(express.json(), authMiddleware);
  const detection: Detection = { unavailable: [], servers: [
    { agent: 'claude', name: 'github', transport: { type: 'stdio', command: 'gh-mcp', args: [], env: { GITHUB_TOKEN: 'detected-secret-1' } } }
  ] };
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
    const definition = { name: 'files', enabled: true, transport: { type: 'stdio', command: 'mcp-files', args: [], env: { FILES_TOKEN: 'route-secret-1' } }, projectOverrides: {} };
    const created = await send('POST', '', definition);
    assert.equal(created.status, 201);
    const createdText = await created.text();
    assert.ok(!createdText.includes('route-secret-1'));
    assert.match(createdText, /FILES_TOKEN/);

    // A paired device can read, but cannot add, edit, delete, or import.
    const offer = access.create({ id: 'test-node', name: 'Fixture', origin });
    const paired = access.redeem(offer.code, 'test-node', origin, 'Phone');
    const device = { Origin: origin, Cookie: `${DEVICE_COOKIE}=${paired.token}` };
    assert.equal((await send('POST', '', { ...definition, name: 'evil' }, device)).status, 403);
    assert.equal((await send('PUT', '/files', definition, device)).status, 403);
    assert.equal((await send('DELETE', '/files', undefined, device)).status, 403);
    assert.equal((await send('POST', '/import', { agent: 'claude', name: 'github' }, device)).status, 403);
    assert.equal((await send('GET', '/detected', undefined, device)).status, 403);
    const read = await fetch(endpoint, { headers: device });
    assert.equal(read.status, 200);
    assert.ok(!(await read.text()).includes('route-secret-1'));

    // Validation runs before any write.
    assert.equal((await send('POST', '', { ...definition, name: 'bad name' })).status, 400);
    assert.equal((await send('POST', '', { ...definition, name: 'web', transport: { type: 'http', url: 'file:///etc/passwd', headers: {} } })).status, 400);

    // Detection shows names only; import copies the values server-side.
    const detected = await (await send('GET', '/detected')).text();
    assert.ok(!detected.includes('detected-secret-1'));
    assert.match(detected, /"envKeys":\["GITHUB_TOKEN"\]/);
    const imported = await send('POST', '/import', { agent: 'claude', name: 'github' });
    assert.equal(imported.status, 201);
    assert.ok(!(await imported.text()).includes('detected-secret-1'));
    assert.ok(readFileSync(join(directory, 'mcp-server-secrets.json'), 'utf8').includes('detected-secret-1'));

    assert.equal((await send('DELETE', '/files')).status, 200);
    const audit = readFileSync(join(directory, 'mutations', 'audit.jsonl'), 'utf8');
    assert.match(audit, /"operation":"mcp_server.configure".*"result":"completed"/);
    assert.match(audit, /"actor":"device:[^"]+","operation":"mcp_server.configure"[^\n]*"reason":"owner_required"/);
    for (const secret of ['route-secret-1', 'detected-secret-1']) {
      assert.ok(!audit.includes(secret));
      assert.ok(!logged.join('\n').includes(secret));
    }
  } finally {
    [console.log, console.warn, console.error] = restore;
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previous === undefined) delete process.env.PARASAUR_MCP_SERVERS_PATH; else process.env.PARASAUR_MCP_SERVERS_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
