/**
 * MCP servers the owner makes available to Manager Chat agents. Stored once
 * on central: definitions in config/mcp-servers.json, env and header values
 * in a separate private secrets file (the same split as the memory gateway's
 * key). The resolved list for one project and backend travels with each turn,
 * so a worker never stores it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk';
import type {
  McpBackendId, McpProjectOverrideInput, McpProjectOverrideView, McpServerInput, McpServerView, McpTransportView
} from '@git-agent-harness/contracts';
import { MCP_BACKENDS } from '@git-agent-harness/contracts';
import { writeFileAtomic } from '../atomicFile.js';
import { registerSecretValue } from './redactText.js';

interface StoredServer {
  name: string;
  enabled: boolean;
  transport: McpTransportView;
  projectOverrides: Record<string, McpProjectOverrideView>;
}
/** Secret values by scope (`name`, or `name\0profile` for a replacing override). */
type Secrets = Record<string, Record<string, string>>;

function storePath(): string {
  return process.env.PARASAUR_MCP_SERVERS_PATH || resolve(process.cwd(), 'config/mcp-servers.json');
}
function secretsPath(): string {
  return resolve(dirname(storePath()), 'mcp-server-secrets.json');
}

export class McpServerInputError extends Error {}
const invalid = (message: string): never => { throw new McpServerInputError(message); };

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0-\x1f\x7f]/.test(value);
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
// A secret value may hold a tab (some tokens do) but never a line break.
const secretValue = (value: unknown): value is string => typeof value === 'string' && value.length <= 8192 && !/[\0-\x08\x0a-\x1f\x7f]/.test(value);

function httpUrl(value: unknown): value is string {
  if (!text(value, 2048)) return false;
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
}

/** Why a backend cannot receive a transport, or null when it can. Fixed per
 * backend: Claude's and Codex's ACP bridges advertise HTTP MCP, Vibe reads
 * both from its config layer, and AGY's print mode has no session option. */
export function unsupportedReason(backend: McpBackendId): string | null {
  if (backend === 'agy') return 'AGY print mode has no per-session MCP option (its --settings rejects mcpServers), and Parasaur never rewrites ~/.gemini/config/mcp_config.json.';
  return null;
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch {
    // Fail closed: an unreadable store delivers no servers rather than a
    // partial set, and the owner sees the error when listing.
    throw new Error('The MCP server store is unreadable.');
  }
}

function readStored(): StoredServer[] {
  const data = readJson(storePath());
  return object(data) && Array.isArray(data.servers) ? data.servers as StoredServer[] : [];
}
function readSecrets(): Secrets {
  const data = readJson(secretsPath());
  return object(data) ? data as Secrets : {};
}

function view(server: StoredServer): McpServerView {
  return {
    ...server,
    unsupported: Object.fromEntries(MCP_BACKENDS.map(backend => [backend, unsupportedReason(backend)])) as McpServerView['unsupported']
  };
}

export function listMcpServers(): McpServerView[] {
  return readStored().map(view);
}

/** Validate a client transport and merge its secrets: a null keeps the stored value. */
function acceptTransport(input: unknown, previous: Record<string, string>): { transport: McpTransportView; secrets: Record<string, string> } {
  if (!object(input)) return invalid('Choose a stdio command or an HTTP URL.');
  const field = input.type === 'stdio' ? 'env' : input.type === 'http' ? 'headers' : invalid('Choose a stdio command or an HTTP URL.');
  const values = input[field] ?? {};
  if (!object(values) || Object.keys(values).length > 64) return invalid(`Provide at most 64 ${field === 'env' ? 'environment variables' : 'headers'}.`);
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!(field === 'env' ? ENV_NAME : HEADER_NAME).test(key)) return invalid(`"${key.slice(0, 64)}" is not a valid ${field === 'env' ? 'environment variable' : 'header'} name.`);
    if (value === null) {
      if (!(key in previous)) return invalid(`Enter a value for ${key}.`);
      secrets[key] = previous[key];
    } else if (secretValue(value)) secrets[key] = value;
    else return invalid(`The value for ${key} must be at most 8192 characters on one line.`);
  }
  if (input.type === 'stdio') {
    if (!text(input.command, 1024)) return invalid('Enter the command to run.');
    if (!Array.isArray(input.args) || input.args.length > 64 || !input.args.every(arg => typeof arg === 'string' && arg.length <= 4096 && !/[\0-\x1f\x7f]/.test(arg))) {
      return invalid('Provide at most 64 single-line arguments.');
    }
    return { transport: { type: 'stdio', command: input.command, args: input.args as string[], envKeys: Object.keys(secrets) }, secrets };
  }
  if (!httpUrl(input.url)) return invalid('Enter an http or https URL.');
  return { transport: { type: 'http', url: input.url, headerKeys: Object.keys(secrets) }, secrets };
}

const scope = (name: string, profile?: string) => profile === undefined ? name : `${name}\0${profile}`;

function writeAll(servers: StoredServer[], secrets: Secrets): void {
  // Secrets first: a crash between the writes leaves an unused secret, never
  // a definition whose secret is missing.
  writeFileAtomic(secretsPath(), JSON.stringify(secrets, null, 2));
  writeFileAtomic(storePath(), JSON.stringify({ servers }, null, 2));
}

/** Create or replace a server. `previousName` renames, carrying kept secrets. */
export function saveMcpServer(input: unknown, previousName?: string): McpServerView {
  if (!object(input)) return invalid('Describe the MCP server.');
  const body = input as Partial<McpServerInput>;
  if (typeof body.name !== 'string' || !NAME.test(body.name)) return invalid('Use 1–64 letters, digits, hyphens, or underscores for the name.');
  if (typeof body.enabled !== 'boolean') return invalid('Choose whether the server is enabled.');
  const overrides = body.projectOverrides ?? {};
  if (!object(overrides) || Object.keys(overrides).length > 256) return invalid('Provide at most 256 project overrides.');
  const servers = readStored();
  const secrets = readSecrets();
  const origin = previousName ?? body.name;
  const exists = (name: string) => servers.some(server => server.name === name);
  if (previousName !== undefined && !exists(previousName)) return invalid('That MCP server no longer exists. Refresh and try again.');
  if (body.name !== previousName && exists(body.name)) return invalid(`An MCP server named ${body.name} already exists.`);

  const nextSecrets: Secrets = Object.fromEntries(Object.entries(secrets).filter(([key]) => key !== origin && !key.startsWith(`${origin}\0`)));
  const base = acceptTransport(body.transport, secrets[scope(origin)] ?? {});
  nextSecrets[scope(body.name)] = base.secrets;
  const projectOverrides: Record<string, McpProjectOverrideView> = {};
  for (const [profile, value] of Object.entries(overrides)) {
    if (!text(profile, 128)) return invalid('A project override names an invalid project.');
    const override = value as McpProjectOverrideInput;
    if (!object(override)) return invalid(`Choose an override for ${profile}.`);
    if (override.mode === 'enable' || override.mode === 'disable') projectOverrides[profile] = { mode: override.mode };
    else if (override.mode === 'replace') {
      const replaced = acceptTransport(override.transport, secrets[scope(origin, profile)] ?? {});
      projectOverrides[profile] = { mode: 'replace', transport: replaced.transport };
      nextSecrets[scope(body.name, profile)] = replaced.secrets;
    } else return invalid(`Choose enable, disable, or replace for ${profile}.`);
  }
  const stored: StoredServer = { name: body.name, enabled: body.enabled, transport: base.transport, projectOverrides };
  const index = servers.findIndex(server => server.name === origin);
  if (index >= 0) servers[index] = stored; else servers.push(stored);
  writeAll(servers, nextSecrets);
  return view(stored);
}

export function deleteMcpServer(name: string): boolean {
  const servers = readStored();
  const remaining = servers.filter(server => server.name !== name);
  if (remaining.length === servers.length) return false;
  const secrets = Object.fromEntries(Object.entries(readSecrets()).filter(([key]) => key !== name && !key.startsWith(`${name}\0`)));
  writeAll(remaining, secrets);
  return true;
}

function toAcp(name: string, transport: McpTransportView, secrets: Record<string, string>): McpServer {
  const pairs = (keys: string[]) => keys.filter(key => key in secrets).map(key => ({ name: key, value: secrets[key] }));
  return transport.type === 'stdio'
    ? { name, command: transport.command, args: transport.args, env: pairs(transport.envKeys) }
    : { type: 'http', name, url: transport.url, headers: pairs(transport.headerKeys) };
}

/** The servers one project's chat on `backend` receives, in ACP's shape.
 * A server the backend cannot take is skipped and named in the server log
 * (never its values); Settings shows the same reason for that server. */
export function resolveMcpServers(profile: string, backend: string): McpServer[] {
  let servers: StoredServer[];
  let secrets: Secrets;
  try { servers = readStored(); secrets = readSecrets(); }
  catch (error) {
    console.error(`[mcp] ${error instanceof Error ? error.message : 'The MCP server store is unreadable.'} No MCP servers were given to this chat.`);
    return [];
  }
  const resolved: McpServer[] = [];
  for (const server of servers) {
    const override = server.projectOverrides[profile];
    if (override?.mode === 'disable' || (!override && !server.enabled)) continue;
    const replaced = override?.mode === 'replace';
    const transport = replaced ? override.transport : server.transport;
    const reason = (MCP_BACKENDS as string[]).includes(backend)
      ? unsupportedReason(backend as McpBackendId)
      : 'Managed MCP servers reach only Claude, Codex, Vibe and AGY.';
    if (reason) {
      console.warn(`[mcp] ${backend} chat for ${profile} did not receive MCP server ${server.name}: ${reason}`);
      continue;
    }
    resolved.push(toAcp(server.name, transport, secrets[scope(server.name, replaced ? profile : undefined)] ?? {}));
  }
  return resolved;
}

/** Validate a resolved list received with a worker turn; its values become
 * known secrets so the worker's redaction covers them too. */
export function parseResolvedMcpServers(value: unknown): McpServer[] | undefined {
  if (value === undefined) return undefined;
  const bad = () => new Error('Invalid MCP server list.');
  if (!Array.isArray(value) || value.length > 256) throw bad();
  const pairs = (entries: unknown, pattern: RegExp) => {
    if (!Array.isArray(entries) || entries.length > 64) throw bad();
    return entries.map(entry => {
      if (!object(entry) || typeof entry.name !== 'string' || !pattern.test(entry.name) || !secretValue(entry.value)) throw bad();
      registerSecretValue(entry.value);
      return { name: entry.name, value: entry.value };
    });
  };
  return value.map((server): McpServer => {
    if (!object(server) || typeof server.name !== 'string' || !NAME.test(server.name)) throw bad();
    if (server.type === 'http') {
      if (!httpUrl(server.url)) throw bad();
      return { type: 'http', name: server.name, url: server.url, headers: pairs(server.headers, HEADER_NAME) };
    }
    if (server.type !== undefined || !text(server.command, 1024) || !Array.isArray(server.args) || server.args.length > 64
      || !server.args.every(arg => typeof arg === 'string' && arg.length <= 4096)) throw bad();
    return { name: server.name, command: server.command, args: server.args as string[], env: pairs(server.env, ENV_NAME) };
  });
}

/** Register every stored secret with the redactor once at startup and after
 * each change, so a value echoed by an agent never reaches a log or message. */
export function registerMcpSecrets(): void {
  try {
    for (const values of Object.values(readSecrets())) for (const value of Object.values(values)) registerSecretValue(value);
  } catch { /* Listing reports an unreadable store. */ }
}

/** Vibe's config layer reads `VIBE_MCP_SERVERS` as its mcp_servers list and
 * merges it with the user's own servers for that process only. */
export function vibeMcpServers(servers: McpServer[]): unknown[] {
  const map = (pairs: { name: string; value: string }[]) => Object.fromEntries(pairs.map(pair => [pair.name, pair.value]));
  return servers.map(server => {
    if (!('type' in server)) return { name: server.name, transport: 'stdio', command: server.command, args: server.args, env: map(server.env) };
    if (server.type === 'http') return { name: server.name, transport: 'streamable-http', url: server.url, auth: { type: 'static', headers: map(server.headers) } };
    throw new Error(`Vibe cannot take MCP transport ${server.type}.`);
  });
}
