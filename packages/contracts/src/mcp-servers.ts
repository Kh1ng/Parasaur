/** MCP servers the owner makes available to Manager Chat agents. Every route
 * is owner-only. A value the owner marks secret is write-only: a view shows
 * it as null, and an edit sends null to keep it. URL query values are always
 * treated as secret. */

/** Backends that receive managed MCP servers. */
export type McpBackendId = 'claude' | 'codex' | 'vibe' | 'agy';
export const MCP_BACKENDS: McpBackendId[] = ['claude', 'codex', 'vibe', 'agy'];

export interface McpValueView { value: string | null; secret: boolean }
export interface McpNamedValueView extends McpValueView { name: string }
/** A null value keeps the stored secret; it is refused for a non-secret
 * entry, for a name with nothing stored, and after the command or URL changes. */
export interface McpValueInput { value: string | null; secret: boolean }
/** A null stdio argument requires its index in the original argument list. */
export interface McpArgInput extends McpValueInput { previousIndex?: number }
export interface McpNamedValueInput extends McpValueInput { name: string }

export type McpTransportView =
  | { type: 'stdio'; command: string; args: McpValueView[]; env: McpNamedValueView[]; cwd: string | null }
  /** `url` has its query values masked. */
  | { type: 'http'; url: string; headers: McpNamedValueView[] };

export type McpTransportInput =
  | { type: 'stdio'; command: string; args: McpArgInput[]; env: McpNamedValueInput[]; cwd?: string | null }
  /** A null url keeps the stored one, query values included. */
  | { type: 'http'; url: string | null; headers: McpNamedValueInput[] };

/** Per-project override: force on, force off, or use a different transport. */
export type McpProjectOverrideView =
  | { profile: string; mode: 'enable' | 'disable' }
  | { profile: string; mode: 'replace'; transport: McpTransportView };
export type McpProjectOverrideInput =
  | { profile: string; mode: 'enable' | 'disable' }
  | { profile: string; mode: 'replace'; transport: McpTransportInput };

export interface McpServerView {
  name: string;
  enabled: boolean;
  transport: McpTransportView;
  projectOverrides: McpProjectOverrideView[];
  /** Per backend: null when the backend receives this server, otherwise why not. */
  unsupported: Record<McpBackendId, string | null>;
}

export interface McpServerInput {
  name: string;
  enabled: boolean;
  transport: McpTransportInput;
  projectOverrides: McpProjectOverrideInput[];
}

/** A server found in an agent's own configuration on central's machine. */
export interface McpDetectedServer {
  agent: McpBackendId;
  name: string;
  /** The agent's own enabled flag. Import always saves the server disabled. */
  enabled: boolean;
  transport: McpTransportView;
  /** Settings the import cannot carry over, such as a bearer token read from an env var. */
  notes: string[];
  /** Identifies this exact definition; an import with a stale digest is refused. */
  digest: string;
}

export interface McpServersSummary {
  servers: McpServerView[];
}
