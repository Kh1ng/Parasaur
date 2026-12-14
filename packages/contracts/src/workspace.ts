/**
 * Orca-style declarative workspace configuration, lifecycle hooks, shared
 * dependency symlinks, and multi-tab workspace scripts.
 *
 * Projects declare `.parasaur/workspace.yaml` (or drop-in `orca.yaml`) in
 * the repository root. Per-project execution policies (`ask` | `run-by-default`
 * | `skip-by-default`, defaulting to `ask`) are owner-only settings stored
 * outside the repository so untrusted repo hooks never execute silently.
 */

export type WorkspaceHookPolicy = 'ask' | 'run-by-default' | 'skip-by-default';

export const WORKSPACE_HOOK_POLICIES: readonly WorkspaceHookPolicy[] = [
  'ask',
  'run-by-default',
  'skip-by-default'
];

export interface WorkspaceScript {
  name: string;
  command: string;
}

export interface WorkspaceConfigSummary {
  /** Which file supplied this config (`.parasaur/workspace.yaml` or `orca.yaml`), or null if none. */
  sourceFile: string | null;
  /** Relative paths symlinked from the main checkout into new worktrees (e.g. `node_modules`, `.venv`). */
  shared: string[];
  /** Shell commands offered when a worktree is created. */
  setup: string[];
  /** Shell commands offered when a worktree is archived. */
  archive: string[];
  /** Named quick-run scripts surfaced as 1-click buttons in the worktree terminal. */
  scripts: WorkspaceScript[];
  /** Effective owner-controlled hook execution policy for this project. */
  policy: WorkspaceHookPolicy;
}

export interface WorkspaceHookRunResult {
  kind: 'setup' | 'archive';
  status: 'succeeded' | 'failed' | 'skipped';
  exitCode: number | null;
  output: string;
  ranAt: string;
}

export interface WorkspaceOverviewItem {
  sessionId: string;
  title: string | null;
  branch: string;
  worktreePath: string | null;
  outcome: 'live' | 'archived' | 'settled';
  dirtyCount: number | null;
  openTerminals: number;
  lastActiveAt: number;
}

export interface WorkspaceOverviewResponse {
  profile: string;
  config: WorkspaceConfigSummary;
  workspaces: WorkspaceOverviewItem[];
}
