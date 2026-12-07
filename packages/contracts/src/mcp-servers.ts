/** MCP servers the owner makes available to Manager Chat agents.
 * Env values and header values are secrets: a client writes them and can
 * only ever read back their names. */

/** Backends that receive managed MCP servers. */
export type McpBackendId = 'claude' | 'codex' | 'vibe' | 'agy';
export const MCP_BACKENDS: McpBackendId[] = ['claude', 'codex', 'vibe', 'agy'];

/** A transport as a client sees it: secret names, never values. */
export type McpTransportView =
  | { type: 'stdio'; command: string; args: string[]; envKeys: string[] }
  | { type: 'http'; url: string; headerKeys: string[] };

/** A transport as a client writes it. A secret value of null keeps the stored
 * value for that name; a name left out is removed. */
export type McpTransportInput =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string | null> }
  | { type: 'http'; url: string; headers: Record<string, string | null> };

/** Per-project override: force on, force off, or use a different transport. */
export type McpProjectOverrideView =
  | { mode: 'enable' | 'disable' }
  | { mode: 'replace'; transport: McpTransportView };
export type McpProjectOverrideInput =
  | { mode: 'enable' | 'disable' }
  | { mode: 'replace'; transport: McpTransportInput };

export interface McpServerView {
  name: string;
  enabled: boolean;
  transport: McpTransportView;
  projectOverrides: Record<string, McpProjectOverrideView>;
  /** Per backend: null when the backend receives this server's transport,
   * otherwise the reason it cannot. */
  unsupported: Record<McpBackendId, string | null>;
}

export interface McpServerInput {
  name: string;
  enabled: boolean;
  transport: McpTransportInput;
  projectOverrides: Record<string, McpProjectOverrideInput>;
}

/** A server found in an agent's own configuration on this node. */
export interface McpDetectedServer {
  agent: McpBackendId;
  name: string;
  transport: McpTransportView;
}

export interface McpServersSummary {
  servers: McpServerView[];
}
