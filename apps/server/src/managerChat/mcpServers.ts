/**
 * MCP servers the owner makes available to Manager Chat agents.
 *
 * One private file on central holds every definition with its values
 * (`~/.config/gah/mcp-servers.json`, 0600, outside any checkout), so a
 * definition and its secrets always change together in one atomic write. The
 * views derive from it with secret values removed. The list resolved for one
 * project and backend travels with each turn; a worker never stores it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk';
import type {
  McpBackendId, McpNamedValueView, McpProjectOverrideView, McpServerView, McpTransportView, McpValueView
} from '@git-agent-harness/contracts';
import { MCP_BACKENDS } from '@git-agent-harness/contracts';
import { writeFileAtomic } from '../atomicFile.js';
import { MIN_MANAGED_SECRET_LENGTH, setManagedSecrets } from './redactText.js';

interface Value { value: string; secret: boolean }
interface NamedValue extends Value { name: string }
type Transport =
  | { type: 'stdio'; command: string; args: Value[]; env: NamedValue[]; cwd: string | null }
  | { type: 'http'; url: string; headers: NamedValue[] };
type Override = { profile: string; mode: 'enable' | 'disable' } | { profile: string; mode: 'replace'; transport: Transport };
interface Server { name: string; enabled: boolean; transport: Transport; projectOverrides: Override[] }

export function mcpStorePath(): string {
  return process.env.PARASAUR_MCP_SERVERS_PATH || resolve(homedir(), '.config/gah/mcp-servers.json');
}

export class McpServerInputError extends Error {}
const invalid = (message: string): never => { throw new McpServerInputError(message); };

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0-\x1f\x7f]/.test(value);
// Names that would resolve through an object prototype are never accepted.
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const serverName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value) && !RESERVED.has(value);
const profileName = (value: unknown): value is string => text(value, 128) && !RESERVED.has(value);
const entryName = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value) && !RESERVED.has(value);
/** One predicate for central's input and a worker's received list. */
const argument = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096 && !/[\0-\x1f\x7f]/.test(value);
// A value may hold a tab (some tokens do) but never a line break.
const valueText = (value: unknown): value is string => typeof value === 'string' && value.length <= 8192 && !/[\0-\x08\x0a-\x1f\x7f]/.test(value);

/** http or https only, and never a username or password in the URL: those
 * belong in a header the owner marks secret. Internal and loopback hosts are
 * allowed: only the owner sets a URL, and the request comes from the
 * owner's own agent. */
function httpUrl(value: unknown): value is string {
  if (!text(value, 2048)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

const queryValues = (url: string) => [...new URL(url).searchParams.values()];
function maskUrl(url: string): string {
  const parsed = new URL(url);
  for (const key of new Set(parsed.searchParams.keys())) parsed.searchParams.set(key, '•••');
  return parsed.toString();
}

/** Whether delivering this transport hands over a secret. */
function carriesSecret(transport: Transport): boolean {
  return transport.type === 'stdio'
    ? transport.args.some(arg => arg.secret) || transport.env.some(entry => entry.secret)
    : transport.headers.some(entry => entry.secret) || queryValues(transport.url).length > 0;
}

function secretValues(transport: Transport): string[] {
  return transport.type === 'stdio'
    ? [...transport.args, ...transport.env].filter(entry => entry.secret).map(entry => entry.value)
    : [...transport.headers.filter(entry => entry.secret).map(entry => entry.value), ...queryValues(transport.url)];
}

/** Why `backend` cannot receive this transport, or null when it can. */
function transportUnsupported(backend: McpBackendId, transport: Transport): string | null {
  if (backend === 'agy') return 'AGY print mode has no per-session MCP option (its --settings rejects mcpServers), and Parasaur never rewrites ~/.gemini/config/mcp_config.json.';
  if (backend === 'vibe' && carriesSecret(transport)) {
    return 'Vibe reads per-session servers only from its environment, which its shell tools inherit, so servers with secret values or URL query values are not given to Vibe.';
  }
  if ((backend === 'claude' || backend === 'codex') && transport.type === 'stdio' && transport.cwd) {
    return 'ACP has no working directory for an MCP server, so a server with one is not given to Claude or Codex.';
  }
  return null;
}

// ---- Store ----------------------------------------------------------------

const warned = new Set<string>();
/** One line per distinct problem per process, never one per turn. */
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[mcp] ${message}`);
}

function storedValue(value: unknown): Value | null {
  return object(value) && valueText(value.value) && typeof value.secret === 'boolean' ? { value: value.value, secret: value.secret } : null;
}
function storedNamed(value: unknown, pattern: RegExp): NamedValue | null {
  const entry = storedValue(value);
  return entry && object(value) && entryName(value.name, pattern) ? { name: value.name, ...entry } : null;
}
function storedTransport(value: unknown): Transport | null {
  if (!object(value)) return null;
  const all = <T>(items: unknown, read: (item: unknown) => T | null): T[] | null => {
    if (!Array.isArray(items)) return null;
    const result = items.map(read);
    return result.every(item => item !== null) ? result as T[] : null;
  };
  if (value.type === 'stdio' && text(value.command, 1024) && (value.cwd === null || text(value.cwd, 1024))) {
    const args = all(value.args, item => { const entry = storedValue(item); return entry && argument(entry.value) ? entry : null; });
    const env = all(value.env, item => storedNamed(item, ENV_NAME));
    return args && env ? { type: 'stdio', command: value.command, args, env, cwd: value.cwd } : null;
  }
  if (value.type === 'http' && httpUrl(value.url)) {
    const headers = all(value.headers, item => storedNamed(item, HEADER_NAME));
    return headers ? { type: 'http', url: value.url, headers } : null;
  }
  return null;
}
function storedServer(value: unknown): Server | null {
  if (!object(value) || !serverName(value.name) || typeof value.enabled !== 'boolean' || !Array.isArray(value.projectOverrides)) return null;
  const transport = storedTransport(value.transport);
  const projectOverrides: Override[] = [];
  for (const item of value.projectOverrides) {
    if (!object(item) || !profileName(item.profile)) return null;
    if (item.mode === 'enable' || item.mode === 'disable') projectOverrides.push({ profile: item.profile, mode: item.mode });
    else if (item.mode === 'replace') {
      const replaced = storedTransport(item.transport);
      if (!replaced) return null;
      projectOverrides.push({ profile: item.profile, mode: 'replace', transport: replaced });
    } else return null;
  }
  return transport ? { name: value.name, enabled: value.enabled, transport, projectOverrides } : null;
}

/** A malformed entry is skipped with one warning; the rest still work. An
 * unreadable file throws, so callers fail closed rather than deliver a partial set. */
function readStore(): Server[] {
  const path = mcpStorePath();
  if (!existsSync(path)) return [];
  let data: unknown;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('The MCP server store is unreadable.'); }
  if (!object(data) || !Array.isArray(data.servers)) throw new Error('The MCP server store is unreadable.');
  const servers: Server[] = [];
  for (const entry of data.servers) {
    const server = storedServer(entry);
    if (server) servers.push(server);
    else warnOnce(`Skipping a malformed entry in ${path}${object(entry) && typeof entry.name === 'string' ? ` (${entry.name.slice(0, 64)})` : ''}.`);
  }
  return servers;
}

const listeners = new Set<() => void>();
/** Called after every change, e.g. to retire idle sessions that hold old credentials. */
export function onMcpStoreChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function writeStore(servers: Server[]): void {
  writeFileAtomic(mcpStorePath(), JSON.stringify({ version: 1, servers }, null, 2));
  refreshMcpRedactions(servers);
  for (const listener of listeners) {
    try { listener(); } catch (error) { console.error(`[mcp] change listener failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

/** Rebuild the redaction set from the store: only marked secrets and URL query values. */
export function refreshMcpRedactions(servers?: Server[]): void {
  try {
    const all = servers ?? readStore();
    setManagedSecrets(all.flatMap(server => [server.transport, ...server.projectOverrides.flatMap(item => item.mode === 'replace' ? [item.transport] : [])]).flatMap(secretValues));
  } catch { /* Listing reports an unreadable store. */ }
}

// ---- Views ----------------------------------------------------------------

const valueView = (entry: Value): McpValueView => ({ value: entry.secret ? null : entry.value, secret: entry.secret });
const namedView = (entry: NamedValue): McpNamedValueView => ({ name: entry.name, ...valueView(entry) });
function transportView(transport: Transport): McpTransportView {
  return transport.type === 'stdio'
    ? { type: 'stdio', command: transport.command, args: transport.args.map(valueView), env: transport.env.map(namedView), cwd: transport.cwd }
    : { type: 'http', url: maskUrl(transport.url), headers: transport.headers.map(namedView) };
}

function view(server: Server): McpServerView {
  const transports = [{ label: null as string | null, transport: server.transport },
    ...server.projectOverrides.flatMap(item => item.mode === 'replace' ? [{ label: item.profile, transport: item.transport }] : [])];
  const unsupported = Object.fromEntries(MCP_BACKENDS.map(backend => {
    const blocked = transports.filter(entry => transportUnsupported(backend, entry.transport));
    if (blocked.length === 0) return [backend, null];
    const reason = transportUnsupported(backend, blocked[0].transport)!;
    const scopes = blocked.map(entry => entry.label ?? 'all projects');
    return [backend, blocked.length === transports.length ? reason : `${reason} Affects: ${scopes.join(', ')}.`];
  })) as McpServerView['unsupported'];
  return {
    name: server.name, enabled: server.enabled, transport: transportView(server.transport),
    projectOverrides: server.projectOverrides.map((item): McpProjectOverrideView => item.mode === 'replace'
      ? { profile: item.profile, mode: 'replace', transport: transportView(item.transport) }
      : { profile: item.profile, mode: item.mode }),
    unsupported
  };
}

export function listMcpServers(): McpServerView[] {
  return readStore().map(view);
}

// ---- Writes ---------------------------------------------------------------

/** Validate one value. Null keeps `previous` only when that was a secret and
 * the command or URL is unchanged: a new endpoint gets fresh credentials. */
function acceptValue(input: unknown, previous: Value | undefined, kept: boolean, label: string, valid: (value: unknown) => value is string): Value {
  if (!object(input) || typeof input.secret !== 'boolean') return invalid(`Choose whether ${label} is secret.`);
  if (input.value === null) {
    if (!previous?.secret || !input.secret) return invalid(`Enter a value for ${label}.`);
    if (!kept) return invalid(`Re-enter the secret value for ${label}: the command or URL changed.`);
    return previous;
  }
  if (!valid(input.value)) return invalid(`The value for ${label} must be at most 8192 characters on one line.`);
  if (input.secret && input.value.length < MIN_MANAGED_SECRET_LENGTH) {
    return invalid(`A secret value needs at least ${MIN_MANAGED_SECRET_LENGTH} characters so chat output can be redacted (${label}).`);
  }
  return { value: input.value, secret: input.secret };
}

function acceptNamed(input: unknown, previous: NamedValue[], kept: boolean, pattern: RegExp, kind: string): NamedValue[] {
  if (!Array.isArray(input) || input.length > 64) return invalid(`Provide at most 64 ${kind}s.`);
  const seen = new Set<string>();
  return input.map(item => {
    if (!object(item) || !entryName(item.name, pattern) || seen.has(item.name)) return invalid(`Each ${kind} needs a distinct valid name.`);
    seen.add(item.name);
    const before = previous.find(entry => entry.name === item.name);
    return { name: item.name, ...acceptValue(item, before, kept, item.name, valueText) };
  });
}

function acceptTransport(input: unknown, previous: Transport | undefined): Transport {
  if (!object(input)) return invalid('Choose a stdio command or an HTTP URL.');
  if (input.type === 'stdio') {
    if (!text(input.command, 1024)) return invalid('Enter the command to run.');
    const cwd = input.cwd ?? null;
    if (cwd !== null && !text(cwd, 1024)) return invalid('Enter a working directory on one line, or leave it empty.');
    const before = previous?.type === 'stdio' ? previous : undefined;
    const kept = before?.command === input.command;
    if (!Array.isArray(input.args) || input.args.length > 64) return invalid('Provide at most 64 arguments.');
    const retained = new Set<number>();
    const args = input.args.map((arg, index) => {
      const label = `argument ${index + 1}`;
      const slot = object(arg) && arg.value === null ? arg.previousIndex : undefined;
      const original = typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 ? before?.args[slot] : undefined;
      const value = acceptValue(arg, original, kept, label, argument);
      if (typeof slot === 'number' && original) {
        if (retained.has(slot)) return invalid(`Each original argument can be kept only once (${label}).`);
        retained.add(slot);
      }
      return value;
    });
    return { type: 'stdio', command: input.command, args, env: acceptNamed(input.env, before?.env ?? [], kept, ENV_NAME, 'environment variable'), cwd };
  }
  if (input.type === 'http') {
    const before = previous?.type === 'http' ? previous : undefined;
    let url: string;
    if (input.url === null) url = before?.url ?? invalid('Enter an http or https URL.');
    else if (httpUrl(input.url)) url = input.url;
    else return invalid('Enter an http or https URL without a username or password.');
    // Query values are secrets, so each must be long enough to redact.
    if (input.url !== null && queryValues(url).some(value => value.length < MIN_MANAGED_SECRET_LENGTH)) {
      return invalid(`URL query values are treated as secrets and need at least ${MIN_MANAGED_SECRET_LENGTH} characters. Move a short parameter into a header.`);
    }
    return { type: 'http', url, headers: acceptNamed(input.headers, before?.headers ?? [], before?.url === url, HEADER_NAME, 'header') };
  }
  return invalid('Choose a stdio command or an HTTP URL.');
}

/** Create or replace a server. `previousName` edits (and may rename) it. */
export function saveMcpServer(input: unknown, previousName?: string): McpServerView {
  if (!object(input)) return invalid('Describe the MCP server.');
  if (!serverName(input.name)) return invalid('Use 1–64 letters, digits, hyphens, or underscores for the name.');
  if (typeof input.enabled !== 'boolean') return invalid('Choose whether the server is enabled.');
  const overrides = input.projectOverrides ?? [];
  if (!Array.isArray(overrides) || overrides.length > 256) return invalid('Provide at most 256 project overrides.');
  const servers = readStore();
  const previous = previousName === undefined ? undefined : servers.find(server => server.name === previousName);
  if (previousName !== undefined && !previous) return invalid('That MCP server no longer exists. Refresh and try again.');
  if (input.name !== previousName && servers.some(server => server.name === input.name)) return invalid(`An MCP server named ${input.name} already exists.`);

  const projectOverrides: Override[] = [];
  for (const item of overrides) {
    if (!object(item) || !profileName(item.profile) || projectOverrides.some(other => other.profile === item.profile)) {
      return invalid('Each project override needs a distinct valid project.');
    }
    if (item.mode === 'enable' || item.mode === 'disable') projectOverrides.push({ profile: item.profile, mode: item.mode });
    else if (item.mode === 'replace') {
      const before = previous?.projectOverrides.find(other => other.profile === item.profile);
      projectOverrides.push({ profile: item.profile, mode: 'replace', transport: acceptTransport(item.transport, before?.mode === 'replace' ? before.transport : undefined) });
    } else return invalid(`Choose enable, disable, or replace for ${item.profile}.`);
  }
  const server: Server = { name: input.name, enabled: input.enabled, transport: acceptTransport(input.transport, previous?.transport), projectOverrides };
  writeStore([...servers.filter(other => other !== previous), server]);
  return view(server);
}

export function deleteMcpServer(name: string): boolean {
  const servers = readStore();
  const remaining = servers.filter(server => server.name !== name);
  if (remaining.length === servers.length) return false;
  writeStore(remaining);
  return true;
}

// ---- Delivery -------------------------------------------------------------

/** Where a turn's agent runs: on central, or on a worker over an encrypted
 * (HTTPS, tailnet, loopback tunnel) or plaintext LAN link, or a plain
 * loopback link that carries no central credential. */
export type McpLink = 'local' | 'encrypted' | 'plaintext' | 'unauthenticated';

function toAcp(name: string, transport: Transport): McpServer {
  const pairs = (entries: NamedValue[]) => entries.map(entry => ({ name: entry.name, value: entry.value }));
  return transport.type === 'stdio'
    ? { name, command: transport.command, args: transport.args.map(arg => arg.value), env: pairs(transport.env),
      ...(transport.cwd ? { _meta: { cwd: transport.cwd } } : {}) }
    : { type: 'http', name, url: transport.url, headers: pairs(transport.headers) };
}

/**
 * The servers one turn receives, in ACP's shape, plus the secret values among
 * them (sent to a worker so its own logs are redacted too).
 *
 * Rule: managed servers run only for turns the owner started. A turn from a
 * paired device, a GitLab identity, Telegram or an automatic wake gets none.
 * A server the backend cannot take, or that carries secrets over a plaintext
 * worker link, is withheld and logged once; Settings states the same reasons.
 */
export function resolveMcpServers(profile: string, backend: string, turn: { ownerInitiated: boolean; link: McpLink }): { servers: McpServer[]; secrets: string[] } {
  const none = { servers: [], secrets: [] };
  if (!turn.ownerInitiated) return none;
  if (!(MCP_BACKENDS as string[]).includes(backend)) {
    warnOnce(`${backend} chats do not receive managed MCP servers; only Claude, Codex and Vibe do.`);
    return none;
  }
  if (turn.link === 'unauthenticated') {
    warnOnce('A worker reached over a loopback link without central\'s credential receives no managed MCP servers; register it with authenticated_remote transport.');
    return none;
  }
  let servers: Server[];
  try { servers = readStore(); }
  catch (error) {
    warnOnce(`${error instanceof Error ? error.message : 'The MCP server store is unreadable.'} Chats receive no managed MCP servers until it is fixed.`);
    return none;
  }
  const result: { servers: McpServer[]; secrets: string[] } = { servers: [], secrets: [] };
  for (const server of servers) {
    const override = server.projectOverrides.find(item => item.profile === profile);
    if (override?.mode === 'disable' || (!override && !server.enabled)) continue;
    const transport = override?.mode === 'replace' ? override.transport : server.transport;
    const reason = transportUnsupported(backend as McpBackendId, transport)
      ?? (turn.link === 'plaintext' && carriesSecret(transport) ? 'its secrets are never sent over a plain-HTTP worker link.' : null);
    if (reason) {
      warnOnce(`${backend} did not receive MCP server ${server.name}: ${reason}`);
      continue;
    }
    result.servers.push(toAcp(server.name, transport));
    result.secrets.push(...secretValues(transport));
  }
  return result;
}

/** Validate a list a worker received from central with the same rules as
 * central's own input. Pure: the caller registers the secrets for the turn
 * only after it has checked central's credential. */
export function parseResolvedMcpServers(value: unknown, secrets: unknown): { servers: McpServer[]; secrets: string[] } | undefined {
  if (value === undefined) return undefined;
  const bad = () => new Error('Invalid MCP server list.');
  if (!Array.isArray(value) || value.length > 256) throw bad();
  if (!Array.isArray(secrets) || secrets.length > 4096 || !secrets.every(valueText)) throw bad();
  const pairs = (entries: unknown, pattern: RegExp) => {
    if (!Array.isArray(entries) || entries.length > 64) throw bad();
    const names = new Set<string>();
    return entries.map(entry => {
      if (!object(entry) || !entryName(entry.name, pattern) || !valueText(entry.value) || names.has(entry.name)) throw bad();
      names.add(entry.name);
      return { name: entry.name, value: entry.value };
    });
  };
  const names = new Set<string>();
  const servers = value.map((server): McpServer => {
    if (!object(server) || !serverName(server.name) || names.has(server.name)) throw bad();
    names.add(server.name);
    if (server.type === 'http') {
      if (!httpUrl(server.url)) throw bad();
      return { type: 'http', name: server.name, url: server.url, headers: pairs(server.headers, HEADER_NAME) };
    }
    const cwd = object(server._meta) ? server._meta.cwd : undefined;
    if (server.type !== undefined || !text(server.command, 1024) || !Array.isArray(server.args) || server.args.length > 64
      || !server.args.every(argument) || (cwd !== undefined && !text(cwd, 1024))) throw bad();
    return { name: server.name, command: server.command, args: server.args as string[], env: pairs(server.env, ENV_NAME), ...(cwd ? { _meta: { cwd } } : {}) };
  });
  return { servers, secrets: secrets as string[] };
}

/** Vibe's config layer reads `VIBE_MCP_SERVERS` as its mcp_servers list and
 * merges it with the user's own servers. Resolution never gives Vibe a server
 * with secrets, because that variable reaches Vibe's shell tools. */
export function vibeMcpServers(servers: McpServer[]): unknown[] {
  const map = (pairs: { name: string; value: string }[]) => Object.fromEntries(pairs.map(pair => [pair.name, pair.value]));
  return servers.map(server => {
    if (!('type' in server)) {
      const cwd = server._meta?.cwd;
      return { name: server.name, transport: 'stdio', command: server.command, args: server.args, env: map(server.env), ...(typeof cwd === 'string' ? { cwd } : {}) };
    }
    if (server.type === 'http') return { name: server.name, transport: 'streamable-http', url: server.url, auth: { type: 'static', headers: map(server.headers) } };
    throw new Error(`Vibe cannot take MCP transport ${server.type}.`);
  });
}

/** Env names an import marks secret by default (headers always are). The
 * Settings form uses the same default and shows the choice. */
export const CREDENTIAL_NAME = /TOKEN|KEY|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|SESSION/i;
