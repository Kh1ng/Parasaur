import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const executeFile = promisify(execFile);

// Resolve settings inside the exact agent environment so named accounts
// use their own HOME and CLAUDE_CONFIG_DIR. Return only the policy verdict.
const inspectPolicy = `
const { resolveSettings } = await import(process.argv[1]);
const { effective } = await resolveSettings();
const hasHooks = Object.values(effective.hooks ?? {}).some(entries => entries.length > 0);
const hasPlugins = Object.values(effective.enabledPlugins ?? {}).some(Boolean);
const dynamicPolicy = effective.policyHelper || effective.forceRemoteSettingsRefresh;
const managedOnly = effective.allowManagedPermissionRulesOnly || effective.allowManagedHooksOnly;
process.stdout.write(hasHooks || hasPlugins || dynamicPolicy || managedOnly ? 'blocked' : 'allowed');
`;

/** Refuse configurations in which a Claude tool could skip Parasaur's approval. */
export async function checkScheduledClaudePolicy(
  sdkPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal
): Promise<void> {
  const { stdout } = await executeFile(process.execPath, [
    '--input-type=module', '-e', inspectPolicy, pathToFileURL(sdkPath).href
  ], { cwd, env, signal, timeout: 10_000, maxBuffer: 16_384 }).catch(() => {
    signal.throwIfAborted();
    throw new Error('Could not verify the Claude permission policy for this scheduled run.');
  });
  if (stdout !== 'allowed') {
    throw new Error('Scheduled Claude requires an approval policy without hooks, plugins, or managed settings that can override session permissions.');
  }
}
