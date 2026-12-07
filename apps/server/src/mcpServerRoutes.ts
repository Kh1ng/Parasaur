/** Owner routes for managed MCP servers. A stdio definition is a command the
 * node will run, and definitions can hold credentials in arguments or URLs,
 * so every route, reads included, is owner-only; changes also go through the
 * mutation audit/replay guard. Secret values never appear in a response. */
import { Router, type Response } from 'express';
import { createHmac, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { McpBackendId, McpDetectedServer, McpTransportInput, McpTransportView } from '@git-agent-harness/contracts';
import { requireOwner } from './authMiddleware.js';
import type { mutationSafety } from './mutationSafety.js';
import { agentChildEnv } from './managerChat/childEnv.js';
import { MIN_MANAGED_SECRET_LENGTH } from './managerChat/redactText.js';
import { CREDENTIAL_NAME, deleteMcpServer, listMcpServers, McpServerInputError, refreshMcpRedactions, saveMcpServer } from './managerChat/mcpServers.js';

const run = promisify(execFile);

/** A detected server with its values; values leave this module only into the store on import. */
export interface DetectedWithValues {
  agent: McpBackendId;
  name: string;
  enabled: boolean;
  transport: Extract<McpTransportInput, { type: 'stdio' }> | Extract<McpTransportInput, { type: 'http' }>;
  notes: string[];
}
export interface Detection { servers: DetectedWithValues[]; unavailable: { agent: McpBackendId; reason: string }[] }

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): [string, string][] => record(value)
  ? Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string') : [];

/** Read one agent entry. Claude, AGY and Vibe use flat shapes; Codex's
 * `mcp list --json` nests the transport and reports `enabled` beside it. */
function normalize(agent: McpBackendId, name: string, raw: Record<string, unknown>): DetectedWithValues | null {
  const entry = record(raw.transport) ? { ...raw.transport, enabled: raw.enabled } : raw;
  const notes: string[] = [];
  const enabled = entry.enabled === false || entry.disabled === true ? false : true;
  for (const [field, label] of [['bearer_token_env_var', 'a bearer token read from an environment variable'], ['env_http_headers', 'headers read from environment variables'],
    ['http_headers_helper', 'a header helper command'], ['oauth', 'OAuth sign-in']] as const) {
    if (entry[field]) notes.push(`Not imported: ${label}. Add the credential as a secret header after import.`);
  }
  if (Array.isArray(entry.env_vars) && entry.env_vars.length) notes.push('Not imported: variables the agent passes through from its own environment.');
  if (record(entry.auth) && entry.auth.type === 'oauth') notes.push('Not imported: OAuth sign-in.');
  if (entry.type === 'sse') notes.push('This server uses SSE; Parasaur delivers it as streamable HTTP, which it may not accept.');
  const url = entry.url ?? entry.serverUrl;
  if (typeof url === 'string') {
    const headers = strings(entry.headers ?? entry.http_headers ?? (record(entry.auth) ? entry.auth.headers : undefined))
      .map(([key, value]) => ({ name: key, value, secret: true }));
    return { agent, name, enabled, notes, transport: { type: 'http', url, headers } };
  }
  const [command, ...prefix] = Array.isArray(entry.command) ? entry.command : [entry.command];
  if (typeof command !== 'string') return null;
  // Arguments often carry tokens (`--api-key …`): secret by default whenever
  // they are long enough to redact. The owner can unmark them after import.
  const args = [...prefix, ...(Array.isArray(entry.args) ? entry.args : [])].filter((arg): arg is string => typeof arg === 'string')
    .map(value => ({ value, secret: value.length >= MIN_MANAGED_SECRET_LENGTH }));
  const env = strings(entry.env).map(([key, value]) => ({ name: key, value, secret: CREDENTIAL_NAME.test(key) }));
  return { agent, name, enabled, notes, transport: { type: 'stdio', command, args, env, cwd: typeof entry.cwd === 'string' ? entry.cwd : null } };
}

const readJsonFile = (path: string): unknown => {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
};

/** Read each agent's own user-scope MCP configuration on central's machine,
 * read-only. Claude: ~/.claude.json. Codex: `codex mcp list --json`. Vibe:
 * mcp_servers in $VIBE_HOME/config.toml (via Python's tomllib). AGY: the file
 * `agy mcp add` writes, ~/.gemini/config/mcp_config.json. */
export async function detectAgentMcpServers(home = homedir(), env: NodeJS.ProcessEnv = process.env): Promise<Detection> {
  const detection: Detection = { servers: [], unavailable: [] };
  const options = { timeout: 10_000, maxBuffer: 1_000_000, env: agentChildEnv() };
  const sources: [McpBackendId, () => Promise<unknown>][] = [
    ['claude', async () => (readJsonFile(join(env.CLAUDE_CONFIG_DIR ?? home, '.claude.json')) as Record<string, unknown> | null)?.mcpServers],
    ['agy', async () => (readJsonFile(join(home, '.gemini/config/mcp_config.json')) as Record<string, unknown> | null)?.mcpServers],
    ['codex', async () => {
      const { stdout } = await run('codex', ['mcp', 'list', '--json'], options).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return { stdout: '[]' };
        throw error;
      });
      return Object.fromEntries((JSON.parse(stdout) as { name: string }[]).map(server => [server.name, server]));
    }],
    ['vibe', async () => {
      const path = join(env.VIBE_HOME ?? join(home, '.vibe'), 'config.toml');
      if (!existsSync(path)) return null;
      const { stdout } = await run('python3', ['-I', '-c', 'import json,sys,tomllib;print(json.dumps(tomllib.load(open(sys.argv[1],"rb")).get("mcp_servers",[])))', path], options);
      return Object.fromEntries((JSON.parse(stdout) as Record<string, unknown>[]).map(server => [server.name, server]));
    }]
  ];
  await Promise.all(sources.map(async ([agent, read]) => {
    try {
      const servers = await read();
      if (!record(servers)) return;
      for (const [name, entry] of Object.entries(servers)) {
        const server = record(entry) ? normalize(agent, name, entry) : null;
        if (server) detection.servers.push(server);
      }
    } catch {
      detection.unavailable.push({ agent, reason: `Could not read ${agent}'s MCP configuration on this machine.` });
    }
  }));
  return detection;
}

// The digest binds an import to the definition the owner reviewed. A keyed
// hash, so a digest never helps guess a low-entropy value.
const digestKey = randomBytes(32);
const digestOf = (server: DetectedWithValues) => createHmac('sha256', digestKey).update(JSON.stringify(server)).digest('hex');

function maskedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of new Set(parsed.searchParams.keys())) parsed.searchParams.set(key, '•••');
    if (parsed.username || parsed.password) { parsed.username = '•••'; parsed.password = ''; }
    return parsed.toString();
  } catch { return '(not a valid URL)'; }
}

/** The review card: secret values removed, query values masked. */
export function detectedView(server: DetectedWithValues): McpDetectedServer {
  const { transport } = server;
  const named = (entries: { name: string; value: string | null; secret: boolean }[]) => entries.map(entry => ({ name: entry.name, value: entry.secret ? null : entry.value, secret: entry.secret }));
  const view: McpTransportView = transport.type === 'stdio'
    ? { type: 'stdio', command: transport.command, args: transport.args.map(arg => ({ value: arg.secret ? null : arg.value, secret: arg.secret })), env: named(transport.env), cwd: transport.cwd ?? null }
    : { type: 'http', url: maskedUrl(transport.url ?? ''), headers: named(transport.headers) };
  return { agent: server.agent, name: server.name, enabled: server.enabled, transport: view, notes: server.notes, digest: digestOf(server) };
}

function fail(res: Response, error: unknown) {
  if (error instanceof McpServerInputError) return res.status(400).json({ error: 'invalid_mcp_server', message: error.message });
  // Never echo the error: it can carry a path or a value from the store.
  return res.status(500).json({ error: 'mcp_server_store_unavailable', message: 'Cannot read or write the MCP server store on central.' });
}

export function mcpServersRouter(mutation: ReturnType<typeof mutationSafety>, detect = detectAgentMcpServers): Router {
  refreshMcpRedactions();
  const router = Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const listed = (res: Response, status = 200) => res.status(status).json({ servers: listMcpServers() });
  router.get('/', requireOwner, (_req, res) => {
    try { return listed(res); } catch (error) { return fail(res, error); }
  });
  router.get('/detected', requireOwner, async (_req, res) => {
    const { servers, unavailable } = await detect();
    return res.json({ servers: servers.map(detectedView), unavailable });
  });
  router.post('/', mutation('mcp_server.configure'), requireOwner, (req, res) => {
    try { saveMcpServer(req.body); return listed(res, 201); } catch (error) { return fail(res, error); }
  });
  router.put('/:name', mutation('mcp_server.configure'), requireOwner, (req, res) => {
    try { saveMcpServer(req.body, req.params.name); return listed(res); } catch (error) { return fail(res, error); }
  });
  router.delete('/:name', mutation('mcp_server.configure'), requireOwner, (req, res) => {
    try {
      if (!deleteMcpServer(req.params.name)) return res.status(404).json({ error: 'mcp_server_not_found', message: 'That MCP server no longer exists.' });
      return listed(res);
    } catch (error) { return fail(res, error); }
  });
  router.post('/import', mutation('mcp_server.configure'), requireOwner, async (req, res) => {
    const body = req.body;
    if (!record(body) || typeof body.agent !== 'string' || typeof body.name !== 'string' || typeof body.digest !== 'string') {
      return res.status(400).json({ error: 'invalid_mcp_import', message: 'Name the agent, the server and the definition you reviewed.' });
    }
    const found = (await detect()).servers.find(server => server.agent === body.agent && server.name === body.name);
    if (!found) return res.status(404).json({ error: 'mcp_server_not_found', message: 'That server is no longer in the agent configuration. Refresh and try again.' });
    if (digestOf(found) !== body.digest) {
      return res.status(409).json({ error: 'mcp_import_changed', message: 'That server changed in the agent configuration since you reviewed it. Refresh and review it again.' });
    }
    try {
      // Imported disabled: the owner enables it after reviewing it here.
      saveMcpServer({ name: found.name, enabled: false, transport: found.transport, projectOverrides: [] });
      return listed(res, 201);
    } catch (error) { return fail(res, error); }
  });
  return router;
}
