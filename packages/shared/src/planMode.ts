/**
 * Plan Mode helpers for Manager Chat (T3 Code interaction mode parity).
 *
 * Plan mode instructs the agent to explore read-only and return a concrete
 * step-by-step plan without mutating repository files or running destructive
 * commands. The server enforces the read-only guard for permission auto-approval
 * during plan-mode turns.
 */

export type ChatInteractionMode = 'build' | 'plan';

export const PLAN_MODE_DIRECTIVE = [
  '[PLAN MODE — READ-ONLY]',
  'Explore the repository and draft a concise, concrete implementation plan.',
  'Do NOT modify files, create commits, push branches, or run mutating commands.',
  'Structure your plan with:',
  '1. Goal & scope',
  '2. Concrete numbered steps (citing exact file paths)',
  '3. Risks / edge cases',
  '4. Verification commands',
  'Wait for the operator to approve and switch to Build mode before making edits.'
].join('\n');

export function framePlanModePrompt(userMessage: string): string {
  const trimmed = userMessage.trim();
  return `${PLAN_MODE_DIRECTIVE}\n\nOperator request:\n${trimmed}`;
}

export function frameApprovePlanPrompt(planSummary?: string): string {
  const excerpt = planSummary?.trim();
  if (!excerpt) {
    return 'The plan above is approved. Switch to implementation and execute the plan step by step, verifying each step before finishing.';
  }
  const bounded = excerpt.length > 2000 ? `${excerpt.slice(0, 2000)}\n…` : excerpt;
  return `The plan is approved. Execute it step by step and run the verification commands before finishing.\n\nApproved plan reference:\n${bounded}`;
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'list', 'inspect', 'glob', 'grep', 'fetch']);
const READ_ONLY_NAMES = new Set([
  'read_file', 'read', 'view_file', 'list_dir', 'find_by_name', 'grep_search',
  'glob', 'grep', 'ls', 'search', 'todowrite', 'update_plan'
]);

/** Returns true only when a tool call is strictly read-only and safe in Plan mode. */
export function isPlanModeReadOnlyTool(kind: string | null | undefined, name: string | null | undefined): boolean {
  const k = (kind ?? '').trim().toLowerCase();
  if (k && READ_ONLY_KINDS.has(k)) return true;
  const n = (name ?? '').trim().toLowerCase();
  if (n && READ_ONLY_NAMES.has(n)) return true;
  return false;
}
