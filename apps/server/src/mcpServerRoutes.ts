/** Owner routes for managed MCP servers. A stdio definition is a command the
 * node will run, so every change is owner-only and goes through the mutation
 * audit/replay guard. Responses carry secret names, never values. */
import { Router, type Response } from 'express';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { McpBackendId, McpDetectedServer, McpTransportInput } from '@git-agent-harness/contracts';
import { requireOwner } from './authMiddleware.js';
import type { mutationSafety } from './mutationSafety.js';
import { agentChildEnv } from './managerChat/childEnv.js';
import { deleteMcpServer, listMcpServers, McpServerInputError, registerMcpSecrets, saveMcpServer } from './managerChat/mcpServers.js';

const run = promisify(execFile);

/** A detected server with its secret values; values never leave this module
 * except into the store on import. */
export interface DetectedWithSecrets { agent: McpBackendId; name: string; transport: Extract<McpTransportInput, { type: 'stdio' }> | Extract<McpTransportInput, { type: 'http' }> }
export interface Detection { servers: DetectedWithSecrets[]; unavailable: { agent: McpBackendId; reason: string }[] }

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): Record<string, string> => record(value)
  ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {};

function normalize(agent: McpBackendId, name: string, entry: Record<string, unknown>): DetectedWithSecrets | null {
  const url = entry.url ?? entry.serverUrl;
  if (typeof url === 'string') {
    const headers = strings(entry.headers ?? entry.http_headers ?? (record(entry.auth) ? entry.auth.headers : undefined));
    return { agent, name, transport: { type: 'http', url, headers } };
  }
  const [command, ...prefix] = Array.isArray(entry.command) ? entry.command : [entry.command];
  if (typeof command !== 'string') return null;
  const args = [...prefix, ...(Array.isArray(entry.args) ? entry.args : [])].filter((arg): arg is string => typeof arg === 'string');
  return { agent, name, transport: { type: 'stdio', command, args, env: strings(entry.env) } };
}

const readJsonFile = (path: string): unknown => {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
};

/** Read each agent's own user-scope MCP configuration on this node, read-only.
 * Claude: ~/.claude.json. Codex: `codex mcp list --json`. Vibe: mcp_servers in
 * $VIBE_HOME/config.toml (parsed by Python's tomllib). AGY: the file
 * `agy mcp add` writes, ~/.gemini/config/mcp_config.json. */
export async function detectAgentMcpServers(home = homedir(), env: NodeJS.ProcessEnv = process.env): Promise<Detection> {
  const detection: Detection = { servers: [], unavailable: [] };
  const sources: [McpBackendId, () => Promise<unknown>][] = [
    ['claude', async () => (readJsonFile(join(env.CLAUDE_CONFIG_DIR ?? home, '.claude.json')) as Record<string, unknown> | null)?.mcpServers],
    ['agy', async () => (readJsonFile(join(home, '.gemini/config/mcp_config.json')) as Record<string, unknown> | null)?.mcpServers],
    ['codex', async () => {
      const { stdout } = await run('codex', ['mcp', 'list', '--json'], { timeout: 10_000, maxBuffer: 1_000_000, env: agentChildEnv() }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return { stdout: '[]' };
        throw error;
      });
      return Object.fromEntries((JSON.parse(stdout) as { name: string; transport: Record<string, unknown> }[]).map(server => [server.name, server.transport]));
    }],
    ['vibe', async () => {
      const path = join(env.VIBE_HOME ?? join(home, '.vibe'), 'config.toml');
      if (!existsSync(path)) return null;
      const { stdout } = await run('python3', ['-I', '-c', 'import json,sys,tomllib;print(json.dumps(tomllib.load(open(sys.argv[1],"rb")).get("mcp_servers",[])))', path], { timeout: 10_000, maxBuffer: 1_000_000, env: agentChildEnv() });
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
      detection.unavailable.push({ agent, reason: `Could not read ${agent}'s MCP configuration on this node.` });
    }
  }));
  return detection;
}

function publicView(server: DetectedWithSecrets): McpDetectedServer {
  const { transport } = server;
  return {
    agent: server.agent, name: server.name,
    transport: transport.type === 'stdio'
      ? { type: 'stdio', command: transport.command, args: transport.args, envKeys: Object.keys(transport.env) }
      : { type: 'http', url: transport.url, headerKeys: Object.keys(transport.headers) }
  };
}

function fail(res: Response, error: unknown) {
  if (error instanceof McpServerInputError) return res.status(400).json({ error: 'invalid_mcp_server', message: error.message });
  // Never echo the error: it can carry a path or a value from the store.
  return res.status(500).json({ error: 'mcp_server_store_unavailable', message: 'Cannot read or write the MCP server store on central.' });
}

export function mcpServersRouter(mutation: ReturnType<typeof mutationSafety>, detect = detectAgentMcpServers): Router {
  registerMcpSecrets();
  const router = Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const changed = (res: Response, status = 200) => {
    registerMcpSecrets();
    return res.status(status).json({ servers: listMcpServers() });
  };
  router.get('/', (_req, res) => {
    try { return res.json({ servers: listMcpServers() }); } catch (error) { return fail(res, error); }
  });
  router.get('/detected', requireOwner, async (_req, res) => {
    const { servers, unavailable } = await detect();
    return res.json({ servers: servers.map(publicView), unavailable });
  });
  router.post('/', mutation('mcp_server.configure'), requireOwner, (req, res) => {
    try { saveMcpServer(req.body); return changed(res, 201); } catch (error) { return fail(res, error); }
  });
  router.put('/:name', mutation('mcp_server.configure'), requireOwner, (req, res) => {
    try { saveMcpServer(req.body, req.params.name); return changed(res); } catch (error) { return fail(res, error); }
  });
  router.delete('/:name', mutation('mcp_server.configure'), requireOwner, (req, res) => {
    try {
      if (!deleteMcpServer(req.params.name)) return res.status(404).json({ error: 'mcp_server_not_found', message: 'That MCP server no longer exists.' });
      return changed(res);
    } catch (error) { return fail(res, error); }
  });
  router.post('/import', mutation('mcp_server.configure'), requireOwner, async (req, res) => {
    const body = req.body;
    if (!record(body) || typeof body.agent !== 'string' || typeof body.name !== 'string') {
      return res.status(400).json({ error: 'invalid_mcp_import', message: 'Name the agent and the server to import.' });
    }
    const found = (await detect()).servers.find(server => server.agent === body.agent && server.name === body.name);
    if (!found) return res.status(404).json({ error: 'mcp_server_not_found', message: 'That server is no longer in the agent configuration. Refresh and try again.' });
    try {
      saveMcpServer({ name: found.name, enabled: true, transport: found.transport, projectOverrides: {} });
      return changed(res, 201);
    } catch (error) { return fail(res, error); }
  });
  return router;
}
