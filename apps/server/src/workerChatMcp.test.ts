import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import type { McpServer } from '@agentclientprotocol/sdk';
import type { ProfileSummary } from '@git-agent-harness/contracts';
import { authMiddleware } from './authMiddleware.js';
import { workerRouteGuard } from './nodeRole.js';
import { createWorkerChatRouter } from './workerChat.js';
import { workerChatConnection } from './remoteChat.js';
import { RegistryService } from './registryService.js';
import { COORDINATOR_SCHEMA_DIGEST } from './coordinatorIdentity.js';
import { DEVICE_COOKIE } from './deviceAccess.js';
import type { ManagerAdapter } from './managerChat/registry.js';
import { redactTextSecrets } from './managerChat/redactText.js';

const fixture: ProfileSummary = JSON.parse(readFileSync(new URL('../tests/fixtures/gah/responses/profile-list.json', import.meta.url), 'utf8'))[0];
const servers: McpServer[] = [{ name: 'files', command: 'mcp-files', args: ['--root', '/w'], env: [{ name: 'FILES_TOKEN', value: 'worker-fixture-secret' }] }];

async function listen(app: express.Express, opened: Server[]): Promise<string> {
  const server = createServer(app);
  opened.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a worker takes managed MCP servers only from central\'s credential, for its own node, with central\'s argument rules', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gah-worker-mcp-'));
  const saved = process.env.COORDINATOR_TOKEN;
  process.env.COORDINATOR_TOKEN = 'worker-mcp-test-token';
  const opened: Server[] = [];
  t.after(async () => {
    for (const server of opened) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    if (saved === undefined) delete process.env.COORDINATOR_TOKEN; else process.env.COORDINATOR_TOKEN = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const received: (McpServer[] | undefined)[] = [];
  const adapter = {
    id: 'claude', displayName: 'Claude', implemented: true,
    async runTurn(_conversation, input) {
      received.push(input.mcpServers);
      // Echo the managed secret split across chunks, as an agent's tool output might.
      if (input.mcpServers?.length) { input.onChunk('token worker-fix'); input.onChunk('ture-secret here'); input.onToolResult('shell', 'FILES_TOKEN=worker-fixture-secret'); }
      return { reply: input.mcpServers?.length ? 'reply worker-fixture-secret' : 'ok', model: null, usage: null };
    },
    listCommands: async () => [], setModel: async () => {}, setReasoningEffort: async () => {}, cancelTurn: async () => {},
    steerTurn: async () => ({ outcome: 'injected' as const }),
    listModels: async () => ({ models: [], currentModelId: null, reasoningEfforts: [], currentReasoningEffortId: null, contextUsage: null })
  } satisfies ManagerAdapter;
  const node = { role: 'worker' as const, central_url: 'https://central.test' };
  const app = express();
  app.use(express.json({ limit: '2mb' }), rateLimit({ windowMs: 60_000, limit: 500, validate: false }), authMiddleware, workerRouteGuard(node));
  const retired: unknown[] = [];
  app.use('/api/worker-chat', createWorkerChatRouter({ node, nodeId: 'worker', profiles: async () => [{ ...fixture, name: 'demo', local_path: root }], adapter: () => adapter, sessions: { stateDir: join(root, 'state') }, retireStaleMcp: only => retired.push(only) }));
  const url = await listen(app, opened);
  const turn = (extra: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(`${url}/api/worker-chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ nodeId: 'worker', action: 'run', backend: 'claude', profile: 'demo', repo: fixture.repo, provider: fixture.provider,
      origin: new URL(fixture.web_url!).origin, requestId: `turn-${received.length}-${Math.random().toString(36).slice(2)}`, prompt: 'go', history: [], ...extra })
  });
  const central = { Authorization: 'Bearer worker-mcp-test-token' };

  // A local process (no credential) cannot hand this worker a command to run,
  // nor change what it redacts: the credential is checked before parsing.
  assert.equal((await turn({ mcpServers: servers, mcpSecrets: [] })).status, 403);
  assert.equal((await turn({ mcpServers: [], mcpSecrets: ['local-registered-value'] })).status, 403);
  assert.equal(redactTextSecrets('local-registered-value'), 'local-registered-value');
  // It may still run an ordinary turn; the adapter is told explicitly that there are no servers.
  for (const extra of [{ mcpServers: [], mcpSecrets: [] }, {}]) {
    const plain = await turn(extra);
    assert.equal(plain.status, 200);
    await plain.text();
    assert.deepEqual(received.at(-1), []);
  }
  // Wrong credential, a paired-device cookie (no device access on a worker), another node.
  assert.equal((await turn({ mcpServers: servers, mcpSecrets: [] }, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await turn({ mcpServers: servers, mcpSecrets: [] }, { Cookie: `${DEVICE_COOKIE}=device-token`, Origin: url })).status, 401);
  assert.equal((await turn({ nodeId: 'other', mcpServers: servers, mcpSecrets: [] }, central)).status, 409);
  // Arguments central would refuse are refused here too.
  assert.equal((await turn({ mcpServers: [{ ...servers[0], args: ['line\nbreak'] }], mcpSecrets: [] }, central)).status, 400);
  assert.equal((await turn({ mcpServers: [servers[0], servers[0]], mcpSecrets: [] }, central)).status, 400);
  // Central's credential: applied, and acknowledged before any output.
  const accepted = await turn({ mcpServers: servers, mcpSecrets: ['worker-fixture-secret'] }, central);
  assert.equal(accepted.status, 200);
  const raw = await accepted.text();
  const events = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events[0], { type: 'mcp', count: 1 });
  // Redacted on the worker, before anything leaves it.
  assert.ok(!raw.includes('worker-fixture-secret'), raw);
  assert.equal(events.filter(event => event.type === 'chunk').map(event => event.text).join(''), 'token [REDACTED:MCP_SECRET] here');
  assert.deepEqual(retired.at(-1), { profile: 'demo', mcpServers: servers, exceptKey: 'demo' });
  assert.deepEqual(received.at(-1), servers);
  assert.deepEqual(received.filter(list => list?.length), [servers], 'only the authenticated turn reached the adapter with servers');
});

test('central stops a turn whose worker predates managed MCP servers instead of running it without them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gah-old-worker-'));
  const opened: Server[] = [];
  t.after(async () => {
    for (const server of opened) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    rmSync(root, { recursive: true, force: true });
  });
  // An older worker: rejects the capability query as an unknown action,
  // and would run any turn without the servers.
  const old = express();
  old.use(express.json());
  let runs = 0;
  old.post('/api/worker-chat', (req, res) => {
    if (req.body.action !== 'run') return void res.status(400).json({ error: 'Unknown worker chat action.' });
    runs++;
    res.status(200).set({ 'Content-Type': 'application/x-ndjson' });
    res.end(`${JSON.stringify({ type: 'result', result: { reply: 'ran without tools', model: null, usage: null } })}\n`);
  });
  const url = await listen(old, opened);
  const registry = new RegistryService(join(root, 'registry.json'));
  registry.registerNode({ node_id: 'old', display_name: 'Old worker', advertised_url: url, version: '0.1.0', schema_digest: COORDINATOR_SCHEMA_DIGEST, transport_mode: 'loopback', secret_ref: 'env:UNUSED', profiles: ['demo'] });
  const remote = workerChatConnection(registry, 'old', 'demo', { ...fixture, web_url: fixture.web_url }).adapter('claude');
  const input = { prompt: 'go', history: [], onChunk() {}, onToolResult() {} };
  await assert.rejects(remote.runTurn({ key: 'k', profile: 'demo' }, { ...input, mcpServers: servers }), /Old worker predates managed MCP servers/);
  assert.equal(runs, 0, 'refused before the turn was sent');
  assert.equal((await remote.runTurn({ key: 'k', profile: 'demo' }, { ...input, mcpServers: [] })).reply, 'ran without tools');
});
