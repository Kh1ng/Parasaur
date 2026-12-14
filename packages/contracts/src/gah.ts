/**
 * Typed contracts for the `gah` CLI's JSON outputs (`status --json`,
 * `report --json`, `events --json`, `ledger work --json`).
 *
 * These mirror the Rust serde structs field-for-field (src/status.rs,
 * src/report.rs, src/events.rs, src/ledger.rs) rather than being loosely
 * typed as `any`/`unknown` -- the whole point of the frontend
 * productization pass is that "unknown" and "zero" must never be
 * conflated, and that only holds if the types actually distinguish
 * `T | null | undefined` from `T`.
 *
 * If you add a field on the Rust side, add it here too. If a field is
 * `Option<T>` in Rust, it's `T | null` here (serde_json serializes `None`
 * as `null`, never omits the key unless the struct uses
 * `skip_serializing_if`, in which case it's simply absent -- marked
 * optional with `?` below where that's the case).
 */

import type { NodeObservationSnapshot, NodeResourcePressure } from './registry.js';
import type { DeliveryReceipt } from './ws.js';

// ---------------------------------------------------------------------------
// gah status --json (src/status.rs)
// ---------------------------------------------------------------------------

export interface ProfileIdentity {
  profile: string;
  display_name: string;
  repo_id: string;
  provider: string;
  local_path: string;
  default_target_branch: string;
  max_fix_attempts_per_mr: number;
  max_implementation_failures_per_ticket: number;
  max_open_managed_mrs: number;
  /** Resolved per-repo merge policy (inherits canonical/defaults policy
   * when the profile doesn't set its own). */
  merge_policy: string;
  /** Effective issue intake policy for this profile. */
  issue_intake_policy: IssueIntakePolicy;
}

export interface IssueIntakePolicy {
  mode: string;
  canonical_autonomous_label: string;
  trusted_human_authors: string[];
  trusted_bot_authors: string[];
  github_issue_author_allowlist: string[];
}

export type ObservationStatusValue = 'ok' | 'error';

export interface ObservationStatus {
  status: ObservationStatusValue;
}

export interface Observations {
  sync: ObservationStatus;
  availability: ObservationStatus;
  ledger: ObservationStatus;
}

/** Issue #230: health of the automatic post-attempt telemetry export
 * pipeline. Distinguishes never-run, healthy, stale (no recent success),
 * retrying (a recent failure within its own retry budget), and failed
 * (retries exhausted, needs operator attention). */
export type ExportHealthStatusKind = 'never_run' | 'healthy' | 'stale' | 'retrying' | 'failed';

export interface ExportHealth {
  status: ExportHealthStatusKind;
  schema_version: number;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  last_error_class: string | null;
  /** Latest ledger entry timestamp reflected in a successful export. */
  exported_watermark: string | null;
  /** Cumulative count of telemetry records ever exported. */
  record_count: number;
  /** True when the most recent export attempt failed and a retry is owed. */
  retry_pending: boolean;
}

// Issue #966 (#863 gap 2): per-backend-instance skill inventory -- what GAH
// intends bound vs. what a backend instance last self-reported having.

export interface SkillDrift {
  /** Bound in GAH but missing from the backend's self-reported set. */
  bound_not_observed: string[];
  /** Present on the backend but not bound in GAH -- the #863 hand-edit
   * scenario (an operator reconfigured a backend's skills out-of-band). */
  observed_not_bound: string[];
}

export interface SkillInventoryView {
  backend: string;
  backend_instance?: string;
  /** Absent means GAH could not resolve what's bound for this instance
   * (store/registry failure), never an empty list -- an instance that was
   * actually resolved and genuinely has nothing bound serializes as `[]`. */
  bound_skill_ids?: string[];
  /** Absent means the backend could not self-report (unknown), never an
   * empty list -- a backend that was actually asked and confirmed zero
   * skills serializes as `[]`. */
  observed_skill_ids?: string[];
  observed_at?: string;
  observation_age_seconds?: number;
  /** `true` means the dashboard must not present this observation as live
   * truth (same #741 discipline as cached quota data). Absent when there is
   * no observation yet to judge freshness of. */
  observation_stale?: boolean;
  drift?: SkillDrift;
  /** When a worker last fetched the bound resolution from central, and how
   * old that last-known-good cache is now. Absent for local banks. */
  skill_cache_resolved_at?: string;
  skill_cache_age_seconds?: number;
}

export type AvailabilityScopeKind = 'backend_wide' | 'model_specific' | 'quota_pool';

export interface AvailabilityScope {
  backend: string;
  /** Exact account when the observation is instance-scoped. */
  backend_instance?: string | null;
  model: string | null;
  /** Present only when this scope is a quota-pool-level observation. */
  quota_pool?: string | null;
  eligible_now: boolean;
  reason: string | null;
  unavailable_until: string | null;
  source: string | null;
  last_error_summary: string | null;
  observed_at: string | null;
  scope: AvailabilityScopeKind | null;
}

export interface RoutingCandidateDiagnostic {
  backend: string;
  backend_instance?: string | null;
  model: string | null;
  quota_pool: string | null;
  default_order: number | null;
  consideration_order: number | null;
  pace_band: string | null;
  cost_class: string | null;
  skip_reason: string | null;
  unavailable_until: string | null;
  reviewer_completed_reviews?: number | null;
  reviewer_outcome_samples?: number | null;
  reviewer_success_rate?: number | null;
  reviewer_later_fix_correlations?: number | null;
  reviewer_human_overrides?: number | null;
  reviewer_false_approvals?: number | null;
  reviewer_false_rejections?: number | null;
  reviewer_average_latency_seconds?: number | null;
  reviewer_quota_backed_reviews?: number | null;
  reviewer_average_api_cost_usd?: number | null;
}

export interface RoutingDiagnostics {
  policy_reordered_candidates: boolean;
  selected_backend: string | null;
  selected_model: string | null;
  selected_quota_pool: string | null;
  selected_pace_band: string | null;
  selected_cost_class: string | null;
  selected_over: string[];
  configured_order?: string[];
  final_order?: string[];
  reviewer_history_status?: string | null;
  reviewer_history_min_samples?: number | null;
  reviewer_history_selected_samples?: number | null;
  reviewer_history_confidence?: string | null;
  candidates: RoutingCandidateDiagnostic[];
  human_summary: string | null;
}

export interface RecentLedgerSummary {
  most_recent_dispatch_timestamp: string;
  most_recent_effective_backend: string;
  most_recent_effective_model: string | null;
  most_recent_work_id: string | null;
  most_recent_mode: string;
  most_recent_validation_result: string | null;
  most_recent_failure_class: string | null;
  most_recent_failure_stage: string | null;
  most_recent_branch: string | null;
  most_recent_mr_url: string | null;
  attempts_started: number | null;
  attempts_completed: number | null;
  human_required: boolean;
  review_timeout_class: string | null;
  review_idle_timeout_seconds: number | null;
  review_hard_timeout_seconds: number | null;
  review_last_progress_secs: number | null;
  routing_diagnostics?: RoutingDiagnostics | null;
}

export interface Blocker {
  kind: string;
  reason?: string | null;
  message?: string | null;
  backend?: string | null;
  model?: string | null;
  until?: string | null;
  source_reference?: string | null;
  /** TICKET-505: stable reason code for HumanRequired blockers. */
  reason_code?: string | null;
  /** Deterministic operator remediation plan for this blocked work item. */
  remediation_plan?: RemediationPlan;
}

export type RemediationAuthority =
  | 'operator'
  | 'paid_route_approver'
  | 'human_reviewer'
  | 'merge_approver'
  | 'profile_maintainer';

export type RemediationActionKind =
  | 'command'
  | 'api_action'
  | 'manual_review'
  | 'manual_merge'
  | 'config_change'
  | 'inspect';

export interface RemediationAction {
  kind: RemediationActionKind;
  summary: string;
  command?: string | null;
  api_action?: string | null;
}

export type RemediationPlan =
  | {
      result: 'plan';
      profile: string;
      work_id?: string | null;
      reference?: string | null;
      reason_code: HumanRequiredReasonCode;
      required_authority: RemediationAuthority;
      safe_actions: RemediationAction[];
    }
  | {
      result: 'no_automatic_remediation';
      profile: string;
      work_id?: string | null;
      reference?: string | null;
      reason_code: HumanRequiredReasonCode;
      required_authority: RemediationAuthority;
      safe_actions: RemediationAction[];
      reason: string;
    };

export interface StatusError {
  subsystem: string;
  message: string;
  incomplete_snapshot: boolean;
}

/** #[serde(rename_all = "SCREAMING_SNAKE_CASE")] on src/sync.rs's enum. */
export type RecommendedAction =
  | 'REUSE_BRANCH'
  | 'CHECK_RUNNER_AND_RETRY_JOB'
  | 'HUMAN_MERGE_DECISION'
  | 'RUN_REVIEW'
  | 'NONE'
  | 'INSPECT_BRANCH'
  | 'INSPECT_MANUALLY';

export interface MergeRequest {
  profile?: string | null;
  branch: string;
  work_id?: string | null;
  id: string | null;
  url: string | null;
  /** Human-readable PR/MR title (TICKET-198). */
  title?: string | null;
  state: string | null;
  draft: boolean;
  merge_status: string | null;
  merged: boolean;
  /** RFC3339 merge timestamp for merged MRs (TICKET-198). */
  merged_at?: string | null;
  ci_passed: boolean;
  ci_pending: boolean;
  /** Backend/model that produced the merge, joined from the ledger (TICKET-198). */
  effective_backend?: string | null;
  effective_model?: string | null;
  /** Review verdict recorded for the merge, joined from the ledger (TICKET-198). */
  review_verdict?: string | null;
  /** Deterministic reason GAH made a reviewer result non-mergeable. */
  review_gate_reason?: string | null;
  /** Immutable PR/MR head commit used for review identity. */
  source_sha?: string | null;
  /** Completed review receipt for this head; suppresses duplicate reviewer calls. */
  last_reviewed_head?: string | null;
  /** A current-head veto that prevents automatic merge without creating a durable hold. */
  merge_review_block_reason?: string | null;
  /** Provider-created commit that landed a merged PR/MR. */
  merge_commit_sha?: string | null;
  review_contract_version: number;
  review_generation?: string | null;
  review_generation_status?: string | null;
  classification: string;
  recommended_action: RecommendedAction;
}

export interface AvailableTicket {
  ticket_path: string;
  work_id: string | null;
  normalized_work_identity: string;
  source: CandidateSource;
  execution_policy: CandidateExecutionPolicy;
  title: string | null;
  recommended_backend: string | null;
  recommended_model: string | null;
  prior_attempt_count: number;
  genuine_agent_failure_count: number;
  last_failure_class: string | null;
  has_active_mr: boolean;
  has_active_claim: boolean;
  human_required: boolean;
  human_required_reason_code?: string | null;
}

export interface WorkWaypointEvidence {
  first_dispatch_at: string | null;
  first_commit_at: string | null;
  first_validation_at: string | null;
  first_pull_request_at: string | null;
}

export type CandidateSource = 'legacy_ticket' | 'github_issue' | 'gitlab_issue';

export interface CandidateExecutionPolicy {
  intake_mode: string;
  explicit_autonomy_required: boolean;
  autonomous_metadata_present: boolean;
  dispatchable_now: boolean;
  exclusion_reason_code: string | null;
  exclusion_reason: string | null;
}

export interface IssueIntakeRejection {
  ticket_path: string;
  work_id: string | null;
  title: string | null;
  provider: string;
  author_login: string | null;
  author_kind: string | null;
  reason_code: string;
  reason: string;
  labels: string[];
}

export interface DependencyObservation {
  identity: string;
  provider: string;
  provider_state: string | null;
  normalized_state: 'open' | 'closed' | 'unknown' | 'missing' | 'inaccessible';
  /** "body" (canonical `Blocked by:` line) | "github_sub_issue" | "gitlab_blocks_link" */
  provenance: string | null;
}

export interface DependencyBlocker {
  ticket_path: string;
  work_id: string;
  title: string;
  reason_code: string;
  reason: string;
  dependencies: DependencyObservation[];
}

export interface ActiveClaim {
  work_id: string;
  pid: number;
  scope: string;
  hostname: string;
  claimed_at: string;
  age_seconds: number;
  /** The agent running the job, once routing has picked one. A running
   * attempt has no ledger entry yet, so this is what names its agent. */
  route?: { backend: string; backend_instance: string; model?: string };
}

export interface PmParentStatus {
  work_id: string;
  source_issue_number: string;
  plan_fingerprint: string;
  child_issue_numbers: string[];
  open_child_count: number;
  completed: boolean;
  reconciled: boolean;
}

/** Host role reported by `gah status --role --json`. Contract compatibility
 * policy (CONTRIBUTING.md "Cross-surface changes"): the union is append-only.
 * `standalone` (added in #1318) is a loopback-only deployment shape of the
 * central control plane; consumers must accept it and treat it as
 * central-equivalent, never as a worker. A role value a consumer does not
 * recognize must fail closed with an upgrade instruction -- never silently
 * default to `central`. The field is optional on the wire ("absent on older
 * CLIs"), and the role is host-local: it never crosses fleet wire formats. */
export interface NodeRoleStatus {
  role: 'central' | 'standalone' | 'worker';
  central_url: string | null;
  /** Latest admission attempt for this profile/repository/central, never a health probe or live lease. */
  central_claim_observation?: CentralClaimObservation;
}

export type CentralClaimObservation =
  | { state: 'not_observed' | 'unavailable' }
  | { state: 'observed'; outcome: 'acquired' | 'refused' | 'unknown'; observed_at: string; work_id: string | null };

/** Dispatch-runtime observation, separate from lock ownership. Null routing facts are unknown. */
export interface RunningWorker {
  /** Absent on workers that do not supervise individual cancellation. */
  cancellable?: boolean;
  profile?: string;
  work_id: string | null;
  run_id: string;
  mode: string;
  backend: string;
  runner: string;
  backend_instance: string;
  requested_model: string | null;
  model: string | null;
  actual_model: string | null;
  node_id: string | null;
  branch: string | null;
  started_at: string;
  attempt: number;
  last_activity_at: string;
  stale_after_seconds: number;
  state: 'running' | 'stale';
}

export interface StatusSnapshot {
  /** Server identity; absent from a standalone CLI status response. */
  node_id?: string;
  display_name?: string;
  /** Server supports exact node-local factory account selection. Absent on older servers. */
  dispatch_backend_instances?: boolean;
  /** Absent on workers that silently ignore dispatch execution controls. */
  dispatch_execution_options?: boolean;
  /** Confirms termination before releasing work and reports observed exit data. */
  dispatch_execution_results?: boolean;
  /** Host role added in #938; absent on older CLIs. */
  node?: NodeRoleStatus;
  node_capacity?: NodeCapacitySettings;
  schema_version: number;
  review_contract_version: number;
  generated_at: string;
  profile: ProfileIdentity;
  /** Per-node observations aggregated by the coordinator. Optional for
   * standalone CLI callers that only want the local node snapshot. */
  nodes?: NodeObservationSnapshot[];
  /** Local node resource pressure (best-effort; nulls preserve unknowns). */
  resource_pressure?: NodeResourcePressure | null;
  /** Event replay cursor for the local node's controller event stream. */
  event_cursor?: string | null;
  observations: Observations;
  merge_requests: MergeRequest[];
  availability: AvailabilityScope[];
  recent_ledger: RecentLedgerSummary | null;
  constraints: Blocker[];
  /** Genuine profile-wide blockers (sync failure, infra unavailable, no
   * viable route) that halt ALL work. A ticket-scoped human_required entry
   * does NOT appear here -- see `blocked_work_items`. Usually empty even
   * when work is blocked; check `blocked_work_items` for that. */
  blockers: Blocker[];
  /** Work items awaiting human action, scoped to the work item(s) they
   * affect -- other eligible work stays dispatchable. This is where a
   * ticket-level human_required review verdict shows up, NOT `blockers`. */
  blocked_work_items: Blocker[];
  /** Issue intake rejections observed during recurring discovery. */
  issue_intake_rejections: IssueIntakeRejection[];
  /** Native issues excluded by unresolved canonical prerequisites. Optional
   * while status schema v1 clients may still be connected to an older CLI. */
  dependency_blockers?: DependencyBlocker[];
  errors: StatusError[];
  available_tickets: AvailableTicket[];
  /** Ledger-derived lifecycle evidence keyed by native work ID aliases. */
  work_waypoint_evidence?: Record<string, WorkWaypointEvidence>;
  active_claims: ActiveClaim[];
  /** Absent on older workers; never infer rows from claims or events. */
  running_workers?: RunningWorker[];
  /** Published PM parents and the current provider-native state of their
   * exact child issue identities. */
  pm_parent_states: PmParentStatus[];
  /** Failed PM planning/publication attempts, keyed by native work ID. */
  pm_decomposition_attempt_counts: Record<string, number>;
  /** Effective bounded retry ceiling for PM decomposition. */
  pm_max_attempts: number;
  fix_attempt_counts: Record<string, number>;
  merge_attempt_counts: Record<string, number>;
  /** Work IDs currently under an out-of-band manager review hold. These
   * remain blocked from automatic review/merge until explicitly released. */
  review_held_work_ids: string[];
  publishing_allow_pr: boolean;
  /** Effective profile policy used to reject newly tracked generated files
   * before commit/push. */
  generated_artifact_deny_patterns: string[];
  max_parallel_workers: number;
  /** How `max_parallel_workers` was reached from the configured baseline.
   * Absent on CLIs without worker scaling. */
  worker_limits?: WorkerLimits;
  open_managed_mr_count: number;
  inflight_implementation_count: number;
  implementation_intake_paused: boolean;
  /** Calendar-UTC factory ledger ceiling; missing costs hold enabled intake. */
  spend_budget?: {
    cost_basis: 'actual' | 'estimated';
    scope: 'recorded-factory-ledger';
    windows: Array<{
      window: 'day' | 'month'; starts_at: string; resets_at: string;
      limit_usd: number; reported_usd: number | null;
      measured_observations: number; unmeasured_observations: number;
      exhausted: boolean; incomplete: boolean;
    }>;
    intake_held: boolean;
    hold_reason: string | null;
    retry_at: string;
  } | null;
  /** Compatibility projection keyed by logical backend name. A `true` value
   * means the executable resolves through the same resolver dispatch uses. */
  backend_configured: Record<string, boolean>;
  /** Effective normalized instance identities. Optional while schema-v1
   * clients may still be connected to an older CLI. */
  backend_instances?: BackendInstanceSummary[];
  /** Issue #230: automatic post-attempt telemetry export health. Optional
   * while schema-v1 clients may still be connected to an older CLI. */
  export_health?: ExportHealth;
  /** Issue #966 (#863 gap 2): per-backend-instance skill inventory. Optional
   * while schema-v1 clients may still be connected to an older CLI. */
  skill_inventory?: SkillInventoryView[];
}

// ---------------------------------------------------------------------------
// gah quota snapshot --json (src/quota_snapshot.rs)
// ---------------------------------------------------------------------------

export interface QuotaUsageSummary {
  usage_unknown_reasons?: Partial<Record<UsageUnknownReason, number>>;
  entries: number;
  attempts: number;
  validation_pass: number;
  success_rate: number | null;
  total_tokens: number | null;
  requests_count: number | null;
  actual_cost_usd: number | null;
  estimated_cost_usd: number | null;
}

export interface QuotaCandidateStatus {
  credential_id?: string | null;
  /** Billing/subscription service, distinct from the runner or model vendor. */
  provider?: string | null;
  backend_instance?: string | null;
  modes: string[];
  backend: string;
  model: string | null;
  quota_pool?: string | null;
  configured: boolean;
  eligible_now: boolean;
  reason?: string | null;
  unavailable_until?: string | null;
  source?: string | null;
  last_error_summary?: string | null;
  observed_at?: string | null;
  usage: QuotaUsageSummary;
  quota_observations?: QuotaObservation[];
}

export type QuotaCheckStatus =
  | 'data'
  | 'no_data'
  | 'failed'
  /** #1336: the source's latest check says it needs a login or key. */
  | 'auth_required'
  /** #1336: a configured candidate expects this allowance source, but the
   * node holds no credential for it, so no check can ever run there. */
  | 'not_configured';

export interface QuotaCheck {
  credential_id?: string | null;
  backend: string;
  provider?: string | null;
  backend_instance?: string | null;
  model?: string | null;
  quota_pool?: string | null;
  /** When the check last ran. Absent only for a `not_configured` source,
   * which has never been checked on that node (#1336). */
  checked_at?: string | null;
  status: QuotaCheckStatus;
  quota_observations?: QuotaObservation[];
  error?: string | null;
  /** #1336: start of the current run of consecutive auth_required
   * failures; repeat refresh markers keep this one timestamp so the whole
   * run stays a single "how long has it been failing". */
  failing_since?: string | null;
}

/** Canonical ledger costs for one exact execution instance, not provider billing. */
export interface QuotaAccountSpend {
  backend: string;
  /** Null history remains unattributed rather than assigned to a default account. */
  backend_instance: string | null;
  observations: number;
  actual_cost_usd: number | null;
  estimated_cost_usd: number | null;
  /** Recorded usage observations without actual cost; not all attempted executions. */
  actual_cost_unknown_observations: number;
}

export interface QuotaSnapshot {
  /** v3 adds auth_required/not_configured checks and optional checked_at;
   * central also accepts legacy v2 worker snapshots. */
  schema_version: number;
  generated_at: string;
  freshness: {
    ledger_observed_at?: string | null;
    availability_observed_at?: string | null;
    quota_checked_at?: string | null;
    quota_observed_at?: string | null;
  };
  quota_checks: QuotaCheck[];
  profile: ProfileIdentity;
  since: string;
  usage: QuotaUsageSummary;
  /** Optional for older workers. Candidate summaries are not account totals. */
  account_spend?: QuotaAccountSpend[];
  candidates: QuotaCandidateStatus[];
}

// ---------------------------------------------------------------------------
// gah doctor --json (src/doctor.rs)
// ---------------------------------------------------------------------------

export type DoctorCheckStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  profile?: string | null;
  name: string;
  status: DoctorCheckStatus;
  detail: string;
}

export interface DoctorSnapshot {
  schema_version: number;
  generated_at: string;
  overall_status: DoctorCheckStatus;
  checks: DoctorCheck[];
}

// ---------------------------------------------------------------------------
// gah report --json (src/report.rs)
// ---------------------------------------------------------------------------

/** Provider dashboard consumption, separate from GAH task accounting and quota caps. */
export interface AccountUsageModel {
  model: string;
  usage_type: 'vibe' | 'vibe_connectors';
  requests?: number | null;
  input_tokens?: number | null;
  cached_input_tokens?: number | null;
  output_tokens?: number | null;
  cost?: number | null;
}

export interface AccountUsageObservation {
  account_id: string;
  workspace_id: string | null;
  period_start: string;
  period_end: string;
  currency: 'USD';
  requests?: number | null;
  input_tokens?: number | null;
  cached_input_tokens?: number | null;
  output_tokens?: number | null;
  cost?: number | null;
  cost_source?: 'dashboard_prices' | null;
  models: AccountUsageModel[];
}

/** Shared quota store record used by quota list and snapshot observations. */
export interface QuotaObservation {
  credential_id?: string | null;
  backend_instance?: string | null;
  quota_pool?: string | null;
  backend: string;
  model?: string | null;
  quota_window?: string | null;
  quota_remaining_percent?: number | null;
  quota_reset_at?: string | null;
  observed_at?: string | null;
  /** When the check ran, on store-derived report rows (#1339). */
  checked_at?: string | null;
  check_error?: string | null;
  usage_source?: string | null;
  account_usage?: AccountUsageObservation | null;
}

export interface BackendModelComparison {
  usage_unknown_reasons?: Partial<Record<UsageUnknownReason, number>>;
  backend_or_model: string;
  is_model: boolean;
  entries: number;
  attempts: number;
  validation_pass: number;
  /** Fraction 0..1, not a percent -- multiply by 100 for display. */
  success_rate: number;
  total_cost_usd: number | null;
  actual_cost_usd: number | null;
  estimated_cost_usd: number | null;
  average_cost_usd: number | null;
  average_duration_seconds: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens?: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  memory_gateway_capture_l0_recorded: number | null;
  requests_count: number | null;
  tokens_per_success: number | null;
  requests_per_success: number | null;
  /** Issue #916: average predicted cost/duration for this group's entries
   *  that carried an estimate, for comparison against average_cost_usd /
   *  average_duration_seconds (the actual outcome). */
  predicted_average_cost_usd: number | null;
  predicted_average_duration_seconds: number | null;
  /** Fraction 0..1 of entries where predicted_difficulty matched the
   *  entry's own difficulty, among entries where both were recorded. */
  predicted_difficulty_match_rate: number | null;
  /** Issue #116: sum of measured per-attempt process-tree CPU time;
   *  null when no attempt in the group had a measured value. */
  total_cpu_time_seconds: number | null;
  /** Issue #116: maximum measured per-attempt tree-wide peak RSS (bytes);
   *  null when no attempt had a measured value. */
  peak_rss_bytes: number | null;
  quota_observations: QuotaObservation[];
  /** [verdict, count] pairs, e.g. ["APPROVE_STRONG", 3]. */
  review_verdict_distribution: [string, number][];
}

/** Clap values shared by `gah report` and `gah ledger summary` (ledger::GroupBy). */
export const REPORT_GROUP_BY_VALUES = ['none', 'backend', 'model', 'skill', 'difficulty', 'backend-difficulty', 'project', 'work-item'] as const;
export type ReportGroupBy = typeof REPORT_GROUP_BY_VALUES[number];

/**
 * Actual token/cost burn observed by GAH itself, aggregated from the
 * manager-chat session logs (#940): every assistant message the backends
 * logged, grouped by backend + account + model + UTC day. Unknown readings
 * remain in their groups and invalidate complete sums. Unlike the
 * dispatch-ledger comparison above, this covers manager-chat turns --
 * where nearly all work happens now -- so subscription-burn questions
 * ("how much of the codex plan did yesterday cost?") have a real answer.
 */
export interface UsageRollupRow {
  backend: string;
  /** Named account instance used for the turn; null is the default account. */
  backend_instance: string | null;
  /** null = the backend's default model for that turn. */
  model: string | null;
  /** UTC day the turn's assistant message was logged, e.g. 2026-08-30. */
  day: string;
  turns: number;
  /** A sum requires a valid reading from every included turn. */
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  /** Independent provider categories; they may overlap other counters. */
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens?: number | null;
  /** null when any included turn did not report cost. */
  estimated_cost_usd: number | null;
}

/** A completed manager-chat turn whose backend did not report counters.
 * Prompt and response text are intentionally excluded. */
export interface UsageUnavailableTurn {
  session_id: string;
  backend: string;
  model: string | null;
  day: string;
}

export interface UsageRollupSummary {
  profile: string;
  /** Inclusive window start (ms epoch) the rollup covers. */
  since: number;
  /** ms epoch of the aggregation. */
  generated_at: number;
  rows: UsageRollupRow[];
  /** Turns whose assistant message reported no usage at all -- counted so
   * silent gaps are visible instead of disappearing the burn. */
  unattributed_turns: number;
  /** Diagnostic identity for every usage-less turn. */
  usage_unavailable: UsageUnavailableTurn[];
  /** Same burn grouped per ticket: issue chats roll up under their issue
   * number, other sessions under their branch, the profile default
   * conversation under a shared bucket. Sorted by tokens desc. */
  tickets: UsageRollupTicketRow[];
}

export interface UsageRollupTicketRow {
  ticket: string;
  /** The session's title, when one was set. */
  title: string | null;
  turns: number;
  total_tokens: number | null;
  /** null when any included turn did not report cost. */
  estimated_cost_usd: number | null;
  /** tokens per backend, e.g. { codex: 1500 }. */
  backends: Record<string, number | null>;
}

export interface ReportData {
  ledger_path: string;
  total_entries: number;
  since: string;
  profile: string | null;
  group_by: string;
  comparisons: BackendModelComparison[];
  trend: ReportTrendPoint[];
}

export interface ReportTrendPoint {
  date: string;
  entries: number;
  validation_pass: number;
  total_tokens: number;
  actual_cost_usd: number | null;
  estimated_cost_usd: number | null;
}

// ---------------------------------------------------------------------------
// gah report --series --bucket daily --json (Issue #142)
// Time-bucketed usage/cost/success-rate series for the trend chart.
// ---------------------------------------------------------------------------

export interface ReportSeriesPoint {
  date: string;
  total_tokens: number;
  actual_cost_usd: number | null;
  estimated_cost_usd: number | null;
  success_rate: number;
}

export interface ReportSeriesData {
  ledger_path: string;
  since: string;
  bucket: string;
  profile: string | null;
  series: ReportSeriesPoint[];
}

// ---------------------------------------------------------------------------
// gah profile list --json (src/main.rs)
// ---------------------------------------------------------------------------

/** Values accepted for a profile's `manager_wake_autonomy`. Mirrors
 * `WakeAutonomy` in src/config.rs (serde snake_case). */
export type WakeAutonomyValue = 'off' | 'review_only' | 'full';

/** Growth past a profile's baseline worker count: automatic while a
 * subscription has quota headroom, and manual through a boost. */
export interface WorkerScalingSettings {
  enabled: boolean;
  /** Ceiling for automatic scaling; unset means twice the baseline. */
  max_workers?: number;
  extra_per_model: number;
  min_remaining_percent: number;
  boost_workers?: number;
  /** `backend/model`; unset boosts every capped model. */
  boost_model?: string;
  /** RFC 3339 expiry; unset lasts until cleared. */
  boost_until?: string;
}

export interface WorkerLimits {
  baseline_workers: number;
  workers: number;
  extra_per_model?: Record<string, number>;
  /** One operator-readable line per grant or refusal. */
  notes?: string[];
}

export interface ProfileSummary {
  name: string;
  display_name: string;
  provider: string;
  repo: string;
  local_path: string;
  /** Workspace configuration metadata; absent on older nodes. */
  artifact_root?: string;
  default_target_branch?: string;
  /** Stable repo identity used for GAH-owned branch/worktree naming
   * (`gah/<repo_id>-<ts>`, `gah-chat-<repo_id>-<session>`). Clients that
   * materialize worktrees MUST use this rather than deriving from `repo`,
   * or prune's prefix matching silently misses their worktrees. */
  repo_id: string;
  /** Effective worktree root (defaults.worktree_base). Chat sessions and
   * other clients that materialize worktrees create theirs here so
   * `gah prune` governs them under one base and naming convention. */
  worktree_base: string;
  /** Human-facing repo link (github.com/... or the gitlab host), null if
   * the provider isn't recognized or a self-hosted gitlab is missing
   * provider_api_base. */
  web_url: string | null;
  /** Absent on older nodes. API URLs containing credentials are omitted from the listing. */
  provider_api_base?: string | null;
  provider_project_id?: string | null;
  /** Max concurrent tickets `gah loop` may run for this profile (null =
   * unset, which the harness treats as 1). */
  max_parallel_workers: number | null;
  /** Effective maximum open managed PRs/MRs for the profile. */
  max_open_managed_mrs: number;
  /** Concurrent-run caps keyed by `backend/model`; a model without an
   * entry is unlimited. Absent on CLIs that do not report them. */
  max_concurrent_per_model?: Record<string, number>;
  /** Native reasoning effort per backend; missing on older CLIs. */
  agent_reasoning_effort?: Record<string, string>;
  /** Absent on CLIs without worker scaling. */
  worker_scaling?: WorkerScalingSettings;
  /** Manager-wake autonomy for this profile (null = unset -> off). */
  manager_wake_autonomy: WakeAutonomyValue | null;
  /** Delivery mode for work results ('pr' | 'handoff'). Defaults to 'pr' if omitted. */
  delivery_mode?: 'pr' | 'handoff';
  /** Whether an approved change to a persisted or wire contract without
   * compatibility evidence waits for a human (#1405). Defaults to true. */
  hold_contract_changes?: boolean;
  /** Effective validation command timeout in seconds for this profile (defaults
   * to 300). If unset in TOML, this is computed and returned as the effective
   * timeout. */
  validation_timeout_seconds: number;
  /** Effective idle window before daily chat maintenance archives a live
   * session. Defaults to 14 when omitted from profile TOML. */
  chat_session_idle_days?: number;
}

/** Owner-only workspace checks. Command text may contain private values and
 * must not be included in public profile/configuration projections. */
export interface ProfileChecks {
  /** Omitted by nodes that do not support the publication gate. */
  validation_required?: boolean;
  profile: string;
  validation_commands: string[];
  auto_fix_commands: string[];
  validation_timeout_seconds: number;
}

/** Catalog ownership is node-qualified. Paths describe the owning worker, never a central checkout. */
export interface ProjectSummary extends ProfileSummary {
  node_id: string;
  /** Conversation identity, not a CLI profile name. Local names remain unchanged. */
  chat_profile: string;
}

export function projectChatProfile(profileName: string, nodeId: string, localNodeId: string): string {
  return nodeId === localNodeId ? profileName : `gah-node:${encodeURIComponent(nodeId)}:${encodeURIComponent(profileName)}`;
}

/** Stable UI key for same-named profiles owned by different nodes. */
export function projectKey(project: Pick<ProjectSummary, 'node_id' | 'name'>): string {
  return JSON.stringify([project.node_id, project.name]);
}

export interface ProjectImportData {
  gitUrl: string;
  /** Omit to import on the central node. */
  nodeId?: string;
  /** Explicitly identify GitLab when importing from a custom host. */
  provider?: 'github' | 'gitlab';
  providerApiBase?: string;
  providerProjectId?: string;
  /** Replace an existing managed checkout after verifying it is clean. */
  reclone?: boolean;
}

export interface GitReviewFile {
  path: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

/** Unified diff for a checkout or a session worktree, served by
 * GET /api/git/diff. `mode: 'worktree'` is uncommitted changes against HEAD
 * (untracked files included as new-file diffs); `mode: 'base'` is the
 * branch's committed changes against `base`. The patch is plain unified
 * diff text; the browser parses it. */
export interface GitDiffResult {
  mode: 'worktree' | 'base';
  /** Branch name; null on a detached HEAD (worktree mode). */
  branch: string | null;
  /** Base branch name when mode is 'base'; null otherwise. */
  base: string | null;
  patch: string;
  readOnly?: boolean;
  /** True when the server hit its file/byte budget and cut the patch short. */
  truncated?: boolean;
  /** Changed files whose content is withheld: sensitive paths, and files
   * whose content is a copy or move of a sensitive file. */
  hiddenFiles?: string[];
  /** True when the patch was produced with `git diff -w`. */
  whitespace?: boolean;
}

export interface GitReviewCommit {
  hash: string;
  short: string;
  subject: string;
}

export interface GitReviewPullRequest {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  /** Published description; null when the provider reports none. */
  body?: string | null;
}

/** Review-only snapshot used by the shared Commit and PR dialog. Paths are
 * resolved on the owning node and never accepted from the browser as roots. */
export interface GitReviewState {
  ownerNodeId: string;
  ownerNodeName: string;
  provider: 'github' | 'gitlab';
  providerLabel: 'pull request' | 'merge request';
  branch: string;
  base: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitReviewFile[];
  commits: GitReviewCommit[];
  changedFiles: string[];
  patch: string;
  existing: GitReviewPullRequest | null;
  readOnly?: boolean;
}

export interface ProjectImportResult {
  project: ProjectSummary;
  checkoutPath: string;
  checkoutStatus: 'cloned' | 'verified' | 'recloned';
  detectedLanguages: string[];
  validationCommands: string[];
}

// ---------------------------------------------------------------------------
// gah config show --json (src/main.rs) -- global defaults
// ---------------------------------------------------------------------------

/** Issue #519: response of `gah telemetry aggregate --json` (HTTP adapter
 * GET /api/telemetry/aggregate). */
export interface TelemetryAggregateReport {
  report_type: string;
  generated_at: string;
  time_range: string | null;
  profile: string | null;
  total_entries: number;
  total_attempts: number;
  successful_attempts: number;
  failed_attempts: number;
  total_cost_usd: number;
  quota_backed_cost_usd: number;
  api_cost_usd: number;
  aggregated_data: TelemetryAggregatedData[];
}

export interface TelemetryAggregatedData {
  dimension_key: string;
  dimension_value: string;
  entries: number;
  attempts: number;
  successful_attempts: number;
  failed_attempts: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  requests_count: number;
  estimated_cost_usd: number;
  actual_cost_usd: number;
  quota_backed_cost_usd: number;
  api_cost_usd: number;
  average_cost_per_attempt: number;
  success_rate: number;
  failure_details: Record<string, number>;
  tool_calls: TelemetryAggregatedBehaviorMetric;
  shell_calls: TelemetryAggregatedBehaviorMetric;
  file_edits: TelemetryAggregatedBehaviorMetric;
  test_runs: TelemetryAggregatedBehaviorMetric;
}

export interface TelemetryAggregatedBehaviorMetric {
  total: number;
  known_attempts: number;
  unknown_attempts: number;
  quality: string;
}

/** Issue #519: one row of `gah claims list --json` (HTTP adapter
 * GET /api/claims). */
export interface WorkClaimDetail {
  work_id: string;
  pid: number;
  hostname: string;
  claimed_at: string;
  is_stale: boolean;
}

/** Issue #519: the remote projection of `gah external-approval inspect --json`.
 * The CLI's local `ledger_path` field is deliberately dropped at the server
 * boundary — remote callers never learn local filesystem layout. */
export interface ExternalApprovalScope {
  profile: string;
  repo_id: string;
  work_id: string;
  credential_label: string;
  operation_kind: string;
  state: string;
  active: boolean;
  allowed_env_vars: string[];
  max_requests: number | null;
  max_dollars: number | null;
  expires_at: string | null;
  purpose: string | null;
  consumed_requests: number;
  consumed_dollars: number | null;
  denial_reason: string | null;
}

/** Exact identity accepted by owner-only external approval mutations. Bounds
 * are deliberately absent: the server cannot broaden the recorded request. */
export interface ExternalApprovalDecisionScope {
  profile: string;
  work_id: string;
  credential_label: string;
  operation_kind: string;
}

export interface ConfigSummary {
  /** Which agent CLI is currently acting as the operator's manager across
   * all profiles/projects (null = unset, so no manager wake happens). */
  current_manager: string | null;
  node_capacity?: NodeCapacitySettings;
  node_resources?: NodeResources;
  /** Issue #653: notification channel settings (no secrets — credentials
   * live in the environment). Optional while schema-v1 clients may still
   * be connected to an older server. */
  notifications?: NotificationSettingsSummary;
}

export interface NodeCapacitySettings {
  worker_memory_mib: number;
  memory_floor_mib: number;
  /** CPU cores one implementation-class worker reserves. Absent on CLIs
   * that only know the memory settings. */
  worker_cpu_cores?: number;
  /** Percent of the node's logical CPUs that load plus reservations may
   * reach before another worker waits. */
  cpu_ceiling_percent?: number;
}

/** What admission measures against on the node, shown beside the limits. */
export interface NodeResources {
  memory_total_mib: number;
  memory_available_mib: number;
  logical_cpus: number;
  load_one: number;
  /** Inside WSL the totals are what Windows grants the VM, not the host's. */
  wsl: boolean;
}

/** Issue #1380: smallest accepted value for both node-capacity settings, in
 * MiB. The Rust side enforces the same bound; the Settings form reads it
 * from here so the limits are not restated per screen. */
export const NODE_CAPACITY_MIN_MIB = 512;

/** Issue #1380: default node-capacity settings. A `memory_floor_mib` of 0
 * keeps the adaptive floor of max(2048 MiB, total memory / 6). */
export const NODE_CAPACITY_DEFAULTS: Required<NodeCapacitySettings> = {
  worker_memory_mib: 4096,
  memory_floor_mib: 0,
  worker_cpu_cores: 2,
  cpu_ceiling_percent: 90,
};

/** Accepted ranges for the CPU settings; the Rust side enforces the same. */
export const NODE_CAPACITY_CPU_LIMITS = { cores: [1, 64], ceiling_percent: [10, 400] } as const;

/** Issue #653: notification channel settings projection. */
export interface NotificationSettingsSummary {
  /** Delivery paused after Telegram rejected a message; save or test to retry. */
  last_error?: string | null;
  /** Issue #1454: the module switch. Absent from older hosts; treat it as
   * `channel !== 'none'`, which is how those hosts behave. */
  enabled?: boolean;
  /** The remembered channel; it delivers only while `enabled`. */
  channel: 'none' | 'telegram' | 'discord';
  telegram_chat_id: string | null;
  /** The variable that carries this channel's credential. */
  credential_env: string | null;
  /** Where the credential was found, never its value. `null` means missing;
   * absent on older hosts. */
  credential_source?: 'file' | 'environment' | null;
}

/** Issue #1454: PUT /api/settings/notifications (owner only). */
export interface NotificationSettingsUpdate {
  enabled: boolean;
  channel?: 'telegram' | 'discord';
  telegram_chat_id?: string | null;
  /** Bot token or webhook URL; written to a 0600 file, never echoed back. */
  credential?: string;
}

/** Issue #1454: POST /api/settings/notifications/test (owner only). */
export interface NotificationTestResult {
  receipt: DeliveryReceipt;
}

export interface RoutingCandidateSummary {
  backend: string;
  instance: string | null;
  model: string | null;
  quota_pool: string | null;
  priority: number;
  included_in_quota: boolean;
  marginal_cost_usd: number | null;
  requires_approval: boolean;
}

export interface BackendInstanceSummary {
  backend_instance: string;
  runner_kind: string;
  /** Named credential on this instance's own node; never a key value. */
  credential_id?: string | null;
  credential_provider?: string | null;
  /** Present in the effective canonical/profile environment. */
  declared?: boolean;
  /** Issue #822: disabled instances stay declared but routing skips them. */
  enabled: boolean;
  logical_backend: string;
  account_label: string | null;
  auth_source_label: string | null;
  quota_pool: string | null;
  supported_models: string[];
  executable_configured: boolean;
  /** Actual resolver result; optional while older schema-v1 nodes remain connected. */
  executable_resolved?: boolean;
  resolution_source?: 'explicit_path' | 'path' | 'wrapper' | 'remote_node' | 'unresolved';
  resolution_error?: string | null;
  config_source?: 'canonical_environment' | 'profile_override';
  auth_ready?: boolean | null;
  healthy?: boolean | null;
  observed_at?: string | null;
  eligible?: boolean | null;
  isolated_state_configured: boolean;
}

export interface ContextOverrideBudgetSummary {
  enabled?: boolean | null;
  soft_limit_tokens?: number | null;
  hard_limit_tokens?: number | null;
  compact_after_tool_calls?: number | null;
  fresh_context_on_review?: boolean | null;
  fresh_context_on_fix?: boolean | null;
  include_full_git_history?: boolean | null;
  include_full_worker_transcript_in_review?: boolean | null;
  recent_history_tokens?: number | null;
}

export interface ContextBudgetSummary {
  enabled: boolean;
  soft_limit_tokens: number;
  hard_limit_tokens: number;
  compact_after_tool_calls: number;
  fresh_context_on_review: boolean;
  fresh_context_on_fix: boolean;
  include_full_git_history: boolean;
  include_full_worker_transcript_in_review: boolean;
  recent_history_tokens: number;
}

export interface ConfigBackendContextSummary {
  backend: string;
  effective: ContextBudgetSummary;
  backend_override: ContextOverrideBudgetSummary | null;
}

export interface ConfigProfileContextSummary {
  global: ContextBudgetSummary;
  profile_override: ContextOverrideBudgetSummary | null;
  /** Effective context budget for every backend this profile actually
   * routes to (pm/improve/review candidates, routine reviewer, escalatory
   * reviewers). `context.backends.<name>` overrides are merged in
   * per-backend, so different routed backends for the same profile can have
   * different effective budgets -- this is what dispatch actually applies. */
  effective_by_backend: ConfigBackendContextSummary[];
}

export interface TaskRoutingRuleSummary {
  modes: string[];
  task_classes: string[];
  difficulties: string[];
  risks: string[];
  candidates: RoutingCandidateSummary[];
}

export interface NotificationSummary {
  configured: boolean;
  /** Secret-safe transport classification; the command itself is never sent. */
  transport: 'telegram' | 'custom_command' | null;
  manager_wake_autonomy: 'off' | 'review_only' | 'full';
  /** Paths are configuration metadata only; file contents are never sent. */
  env_file: string | null;
  env_file_prod: string | null;
}

/** Nonsecret provider event intake and comment policy. */
export interface EventPolicySummary {
  trusted_issue_human_authors: string[] | null;
  trusted_issue_bot_authors: string[] | null;
  allow_issue_comments: boolean;
}

/** Effective read-only profile configuration for Settings’ "effective config"
 * view. Values reflect inheritance through defaults + canonical + repo config
 * for the requested profile. */
export interface ConfigProfileSummary {
  /** Explicit calendar-UTC factory-ledger intake policy; absent on older CLIs. */
  spend_budget?: {
    daily_usd?: number | null;
    monthly_usd?: number | null;
    cost_basis: 'actual' | 'estimated';
  } | null;
  /** Absent on older CLIs; provider event ingestion must fail closed. */
  event_policy?: EventPolicySummary;
  profile: string;
  /** Named OpenHands credential profile; credential values are never returned. */
  oh_profile?: string | null;
  /** Effective delivery behavior for completed work. */
  delivery_mode: 'pr' | 'handoff';
  merge_policy: string;
  max_fix_attempts_per_mr: number;
  max_implementation_failures_per_ticket: number;
  max_review_cycles_per_ticket: number;
  max_paid_reviews_per_ticket: number;
  backend_instances: BackendInstanceSummary[];
  pm_candidates: RoutingCandidateSummary[];
  improve_candidates: RoutingCandidateSummary[];
  review_candidates: RoutingCandidateSummary[];
  task_routing_rules: TaskRoutingRuleSummary[];
  estimate_issue_difficulty?: boolean;
  /** Strict allow-lists by job kind (for example `review`); a kind without an entry is open. */
  allowed_models?: Record<string, RoutingCandidateSummary[]>;
  routine_reviewer: RoutingCandidateSummary | null;
  escalatory_reviewers: RoutingCandidateSummary[];
  context: ConfigProfileContextSummary;
  notifications: NotificationSummary;
  prompt_policies: PromptPolicySummary;
}

export interface PromptPolicyEntrySummary {
  slot: 'worker_guidance' | 'reviewer_guidance';
  task_class: string | null;
  reviewer_tier: 'strong' | 'escalatory' | 'standard' | 'weak' | null;
  source: 'embedded_default' | 'profile_override';
  version: string;
  byte_size: number;
  sha256: string;
}

export interface PromptPolicySummary {
  schema_version: number;
  profile: string;
  revision: number;
  policies: PromptPolicyEntrySummary[];
  rollback_revisions: number[];
}

export interface PromptPolicyMutationResult {
  profile: string;
  previous_revision: number;
  revision: number;
  changed: boolean;
  dry_run: boolean;
  preview_diff: string;
  summary: PromptPolicySummary;
}

/** Browser-safe notification projection returned by the control-plane
 * Settings API. Environment values are reduced to presence booleans before
 * serialization so command contents and credentials cannot reach the DOM. */
export type SettingsNotificationSummary = Omit<NotificationSummary, 'env_file' | 'env_file_prod'> & {
  env_file_configured: boolean;
  env_file_prod_configured: boolean;
};

/** GET /api/config/effective response. The CLI's raw environment-source
 * fields are deliberately replaced at the server boundary. */
export type SettingsConfigProfileSummary = Omit<ConfigProfileSummary, 'notifications'> & {
  notifications: SettingsNotificationSummary;
};

/** Versioned allowlisted response from `gah config show --json --full`. */
export interface ConfigShowFull {
  native_worker_protocol?: number;
  /** Absent on older hosts, which retain factory automation behavior. */
  factory_enabled?: boolean;
  node?: NodeRoleStatus;
  schema_version: number;
  config_path: string;
  current_manager: string | null;
  node_capacity?: NodeCapacitySettings;
  profiles: Record<string, ConfigProfileSummary>;
}

/** Payload for `gah config set` (POST /api/config). `current_manager: null`
 * clears the field. */
export interface ConfigSetData {
  current_manager?: string | null;
  worker_memory_mib?: number;
  memory_floor_mib?: number;
  worker_cpu_cores?: number;
  cpu_ceiling_percent?: number;
  /** Issue #653: none | telegram | discord. Credentials never live in config;
   * save them through PUT /api/settings/notifications. */
  notification_channel?: 'none' | 'telegram' | 'discord';
  /** Issue #1454: the notification module switch. */
  notifications_enabled?: boolean;
  telegram_chat_id?: string | null;
  /** Field names to clear (e.g. "current_manager"). */
  clear?: string[];
}

// ---------------------------------------------------------------------------
// gah events --json (src/events.rs)
// ---------------------------------------------------------------------------

export type ControllerEventType =
  | 'observation_completed'
  | 'action_decided'
  | 'dispatch_started'
  | 'dispatch_finished'
  | 'central_claim_attempt'
  | 'backend_marked_unavailable'
  | 'wait_selected'
  | 'spend_budget_held'
  | 'human_required'
  | 'duplicate_guard_triggered'
  | 'loop_stopped';

export interface ControllerEvent {
  timestamp: string;
  event_type: string;
  profile: string | null;
  work_id: string | null;
  run_id?: string | null;
  reason_code?: string | null;
  details: string;
  remediation_plan?: RemediationPlan | null;
  /** Routes the router passed over, when the dispatch ended because none could take it. */
  skipped?: SkippedRoute[];
  central_claim?: { central_url: string; repo_id: string; outcome: 'acquired' | 'refused' | 'unknown' };
}

/** One backend and model the router considered and passed over (src/events.rs SkippedRoute). */
export interface SkippedRoute {
  backend: string;
  backend_instance?: string | null;
  model?: string | null;
  /** The router's reason code: `max_concurrent_reached`, `authentication_error`… */
  reason: string;
  unavailable_until?: string | null;
}

// TICKET-505: HumanRequired reason codes
export type HumanRequiredReasonCode =
  | 'policy_approval'
  | 'retry_budget_exhausted'
  | 'review_evidence_gate'
  | 'publication_failed'
  | 'review_output_invalid_exhausted'
  | 'review_ceiling_exhausted'
  | 'merge_policy'
  | 'publishing_restriction'
  | 'already_satisfied_unconfirmed'
  | 'configuration_infra'
  | 'fix_retry_cap_exceeded'
  | 'merge_retry_cap_exceeded'
  | 'repeated_setup_failure'
  | 'stuck_loop_gate'
  | 'terminal_harness_failure'
  | 'external_api_approval_required'
  | 'route_unavailable'
  /** Legacy spelling of `route_unavailable`, still read from older ledgers. */
  | 'native_route_unavailable'
  | 'native_handoff_unconfirmed'
  | 'unknown';

export type ControllerActivityStatus = 'running' | 'finished' | 'failed';

/** The loop's most recent decision for a profile and why (#1406). */
export interface LoopDecision {
  timestamp: string;
  /** NextAction kind, e.g. `dispatch_ticket`, `human_required`, `no_op`. */
  kind: string;
  reason: string;
  work_id: string | null;
  reason_code: string | null;
}

export interface ControllerActivity {
  run_id: string;
  profile: string | null;
  work_id: string | null;
  started_at: string;
  finished_at: string | null;
  action: string;
  status: ControllerActivityStatus;
  outcome: string | null;
  /** Routes the router passed over, when the run ended because none could take it. */
  skipped?: SkippedRoute[];
}

// ---------------------------------------------------------------------------
// gah ledger work <id> --json (src/ledger.rs LedgerEntry, full shape)
// ---------------------------------------------------------------------------

export type UsageUnknownReason =
  | 'no_attempt_started'
  | 'backend_not_invoked'
  | 'usage_artifact_missing'
  | 'usage_artifact_unparsed';

export interface LedgerUsage {
  usage_source: string | null;
  usage_unknown_reason?: UsageUnknownReason | null;
  usage_classification?: 'quota_backed' | 'api_key_backed' | 'local_unmetered' | 'unknown' | 'mixed' | 'mixed_or_unknown' | null;
  /** Safe logical execution instance, optionally qualified by quota pool. */
  backend_instance?: string | null;
  /** Model provider; distinct from LedgerEntry.provider (GitHub/GitLab). */
  provider?: string | null;
  actual_model?: string | null;
  actual_model_unknown_reason?: string | null;
  provider_unknown_reason?: string | null;
  account_label?: string | null;
  auth_source_label?: string | null;
  quota_pool?: string | null;
  provider_attribution_source?: 'backend_reported' | 'config_declared' | 'inferred' | 'unknown' | 'mixed' | 'mixed_or_unknown' | null;
  pricing_source?: string | null;
  pricing_version?: string | null;
  cost_unknown_reason?: string | null;
  observed_at?: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens?: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  requests_count: number | null;
  estimated_cost_usd: number | null;
  actual_cost_usd: number | null;
  token_usage_unknown_reason?: string | null;
  /**
   * Issue #119: provenance-aware per-attempt behavior metrics (tool calls,
   * shell calls, file edits, test runs). `null`/`undefined` means the backend
   * did not report it (unknown) — never a real zero.
   */
  behavior_metrics?: AttemptBehaviorMetrics | null;
}

/** Issue #119: how a behavior metric count was obtained. */
export type BehaviorMetricQuality =
  | 'provider_reported'
  | 'structured_event_derived'
  | 'estimated'
  | 'unavailable';

/** Issue #119: a single per-attempt behavior metric with explicit provenance. */
export interface BehaviorMetric {
  /** Known count (`null` = unknown / not reported). */
  count: number | null;
  /** How this count was obtained. */
  quality: BehaviorMetricQuality;
  /** Why the count is unknown when `count` is `null` and quality is `unavailable`. */
  unknown_reason?: string | null;
}

/** Issue #119: normalized per-attempt behavior metrics with provenance. */
export interface AttemptBehaviorMetrics {
  tool_calls?: BehaviorMetric | null;
  shell_calls?: BehaviorMetric | null;
  file_edits?: BehaviorMetric | null;
  test_runs?: BehaviorMetric | null;
}

/** Issue #116: provenance of one per-attempt resource observation. Unknown
 * and unsupported are explicit -- never coerced to zero. */
export type ResourceMetricQuality = 'measured' | 'unsupported' | 'unknown';

export interface ResourceMetric {
  value: number | null;
  quality: ResourceMetricQuality;
  unknown_reason?: string | null;
}

/** Issue #116: per-attempt process-tree resource usage. Kept separate from
 * token/cost accounting; `null` metric = not recorded (pre-capture lines). */
export interface AttemptResourceUsage {
  cpu_time_seconds?: ResourceMetric | null;
  peak_rss_bytes?: ResourceMetric | null;
}

/** TICKET-101: usage for exactly this attempt (not the whole dispatch). An
 * all-null `usage` means "backend didn't report it," never "zero usage." */
export interface AttemptRecord {
  attempt_number: number;
  backend: string;
  effective_model: string | null;
  exit_code: number | null;
  validation_result: string | null;
  failure_class: string | null;
  failure_stage: string | null;
  duration_seconds: number | null;
  diff_path: string | null;
  usage: LedgerUsage;
  /** Issue #116: `null` = ledger line predates resource capture. */
  resources?: AttemptResourceUsage | null;
}

/** Secret-safe canonical route identity persisted for a single attempt.
 * Executable paths and credential values are deliberately excluded. */
export interface ExecutionIdentity {
  runner_kind: string;
  requested_backend: string;
  logical_backend: string;
  backend_instance: string;
  account_label: string | null;
  auth_source_label: string | null;
  quota_pool: string | null;
  requested_model: string | null;
  effective_model: string | null;
}

export interface SkillVersion { id: string; version: string }

export interface AttemptRoutingRecord {
  skills?: SkillVersion[];
  attempt_number: number;
  backend_instance: string;
  effective_model: string | null;
  identity?: ExecutionIdentity | null;
  routing_diagnostics?: RoutingDiagnostics | null;
}

export interface LedgerEntry {
  /** Observed worker CLI termination, independent of validation or publication. */
  remote_execution?: {
    node_id: string;
    termination: { reason: 'exited' | 'cancelled'; exit_code: number | null; signal: string | null };
    receipt_sha256: string;
    context_sha256: string;
  };
  skills?: SkillVersion[];
  timestamp: string;
  session_id: string | null;
  profile: string;
  display_name: string;
  repo_id: string;
  repo: string;
  local_path: string;
  provider: string;
  backend: string;
  requested_backend: string;
  effective_backend: string;
  requested_model: string | null;
  effective_model: string | null;
  routing_reason: string | null;
  fallback_used: boolean;
  confidence_impact: string | null;
  human_required: boolean;
  human_required_reason_code?: string | null;
  routing_diagnostics?: RoutingDiagnostics | null;
  mode: string;
  target_summary: string | null;
  work_id?: string | null;
  source_issue_number?: string | null;
  work_title?: string | null;
  branch: string | null;
  session_dir: string | null;
  duration_seconds: number | null;
  backend_exit_code: number | null;
  validation_result: string | null;
  review_verdict?: string | null;
  review_confidence?: string | null;
  reviewer_backend?: string | null;
  reviewer_model?: string | null;
  review_gate_reason?: string | null;
  review_contract_version?: number | null;
  review_generation?: string | null;
  review_timeout_class?: string | null;
  review_idle_timeout_seconds?: number | null;
  review_hard_timeout_seconds?: number | null;
  review_last_progress_secs?: number | null;
  commit_attempted: boolean;
  commit_created: boolean;
  push_attempted: boolean;
  push_succeeded: boolean;
  mr_attempted: boolean;
  mr_created: boolean;
  mr_url: string | null;
  files_changed: number | null;
  insertions: number | null;
  deletions: number | null;
  error_summary: string | null;
  failure_class?: string | null;
  failure_stage?: string | null;
  /** TICKET-064: retry-loop iterations entered vs. run to completion. */
  attempts_started?: number;
  attempts_completed?: number;
  /** TICKET-101: per-attempt backend/model/duration/usage, in order. */
  attempts?: AttemptRecord[];
  /** Canonical route identity for each attempted launch. */
  attempt_routing?: AttemptRoutingRecord[];
  /** initial | post_review_repair | review | stuck_loop_gate */
  dispatch_reason?: string | null;
  usage: LedgerUsage;
}

// ---------------------------------------------------------------------------
// `gah ledger summary --json` / `gah availability --json` (Issue #861: HTTP
// endpoints for CLI subcommands that had no route yet). `gah sync --json`
// reuses MergeRequest above -- same `sync_mr_to_json` producer as
// StatusSnapshot.merge_requests.
// ---------------------------------------------------------------------------

export interface LedgerSummary {
  usage_unknown_reasons?: Partial<Record<UsageUnknownReason, number>>;
  ledger_path: string;
  entries: number;
  success: number;
  failed: number;
  by_mode: Record<string, number>;
  by_requested_backend: Record<string, number>;
  by_backend: Record<string, number>;
  by_model: Record<string, number>;
  by_failure_class: Record<string, number>;
  fallback_count: number;
  validation_pass: number;
  push_success: number;
  auto_backend_routing_failures: number;
  mr_count: number;
  human_required_count: number;
  attempts_started: number | null;
  attempts_completed: number | null;
  attempts_started_unknown: number;
  attempts_completed_unknown: number;
  average_duration_seconds: number | null;
  usage_input_tokens: number | null;
  usage_output_tokens: number | null;
  usage_reasoning_tokens: number | null;
  usage_cache_read_tokens: number | null;
  usage_cache_write_tokens: number | null;
  usage_total_tokens: number | null;
  usage_requests_count: number | null;
  estimated_cost_usd: number | null;
  actual_cost_usd: number | null;
  last_run: string | null;
  /** Rust omits groups that were not requested. `groupBy=none` omits all groups. */
  grouped_by_backend?: LedgerGroupSummary[];
  grouped_by_model?: LedgerGroupSummary[];
  grouped_by_skill?: LedgerGroupSummary[];
  grouped_by_difficulty?: LedgerGroupSummary[];
  grouped_by_backend_difficulty?: LedgerGroupSummary[];
  /** JSON tuple keys [profile, provider, repository]. */
  grouped_by_project?: LedgerGroupSummary[];
  /** Project tuple plus nullable work id. */
  grouped_by_work_item?: LedgerGroupSummary[];
}

/** `ledger::summary::GroupSummary`; unknown observations remain null. */
export interface LedgerGroupSummary {
  usage_unknown_reasons?: Partial<Record<UsageUnknownReason, number>>;
  group_key: string;
  entries: number;
  attempts: number;
  attempts_started: number | null;
  attempts_completed: number | null;
  attempts_started_unknown: number;
  attempts_completed_unknown: number;
  validation_pass: number;
  success_rate: number | null;
  review_verdict_distribution: Record<string, number>;
  total_cost_usd: number | null;
  actual_cost_usd: number | null;
  estimated_cost_usd: number | null;
  average_cost_usd: number | null;
  average_duration_seconds: number | null;
  cost_per_approve_strong: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  memory_gateway_capture_l0_recorded: number | null;
  requests_count: number | null;
  tokens_per_success: number | null;
  requests_per_success: number | null;
  predicted_average_cost_usd: number | null;
  predicted_average_duration_seconds: number | null;
  predicted_difficulty_match_rate: number | null;
  /** Issue #116: measured per-attempt resource aggregates (null = no
   *  measured observation in the group; unknown is never zero). */
  total_cpu_time_seconds: number | null;
  peak_rss_bytes: number | null;
  quota_observations?: QuotaObservation[];
}

/** One row of the raw, unnormalized `gah availability --json` state dump --
 * distinct from StatusSnapshot's `AvailabilityScope[]`, which is a richer
 * view built via `availability_for_identity`. */
export interface AvailabilityRecord {
  backend: string;
  backend_instance?: string;
  model?: string;
  quota_pool?: string;
  eligible: boolean;
  reason?: string;
  unavailable_until?: string;
  remaining_cooldown?: string;
  source?: string;
  last_error_summary?: string;
}

// ---------------------------------------------------------------------------
// Manager chat backend selection (apps/server-only preference, separate
// from ConfigSummary.current_manager -- that field drives the autonomous
// manager-wake notification path, this drives which backend answers the
// interactive Manager Chat page).
// ---------------------------------------------------------------------------

export interface ManagerBackendInfo {
  id: string;
  displayName: string;
  /** False for backends listed but not wired up yet (see #820/#821). */
  implemented: boolean;
}

export interface ManagerChatSettingsSummary {
  defaultBackend: string;
  profileOverrides: Record<string, string>;
  availableBackends: ManagerBackendInfo[];
  helperRoutes: HelperRoutePreference[];
  /** Global default chat mode. Always present; 'supervised' when unset or
   * unrecognized. Legacy 'ask' reads as 'supervised', 'bypass' as 'auto'. */
  permissionMode: ManagerChatPermissionMode;
  /** Per-project default and ceiling, keyed by profile. Absent = none. */
  projectPermissions?: Record<string, ProjectPermissionPolicy>;
  /** Echo it with a policy change; a stale value is refused (409). */
  policyRevision?: number;
  /** The stored policy could not be read: every chat asks for each action
   * until the owner saves a policy change. */
  policyUnavailable?: boolean;
  /** The stored mode was the old 'bypass' setting, now Auto. */
  legacyBypassNotice?: boolean;
}

/** One-time notice for owners whose stored setting was the old bypass. */
export const LEGACY_BYPASS_NOTICE = 'Your saved setting "Skip prompts for ordinary actions in the chat\'s worktree" is now the Auto mode. Auto still asks before pushes, network commands, sudo, anything outside the chat\'s worktree, tools Parasaur cannot classify, and chats without their own worktree, and it now also asks before build, test, and any git command. To never be asked, choose Full access here.';

/** Codex cannot ask before each edit or command below Full access. */
export const CODEX_MODE_NOTE = 'Codex edits files and runs sandboxed commands inside the worktree without asking. It asks only to leave the worktree sandbox or use the network.';

/** Manager Chat permission modes, strictest first. Server enforced per tool
 * request for chats served on this machine:
 * - supervised: ask before every tool request.
 * - auto-edits: file reads and edits inside the session worktree run; everything else asks.
 * - auto: also runs commands the policy classifies as safe inside the worktree.
 * - full-access: never asks. */
export const PERMISSION_MODES = ['supervised', 'auto-edits', 'auto', 'full-access'] as const;
export type ManagerChatPermissionMode = typeof PERMISSION_MODES[number];

export const PERMISSION_MODE_LABELS: Record<ManagerChatPermissionMode, string> = {
  supervised: 'Supervised',
  'auto-edits': 'Auto-accept edits',
  auto: 'Auto',
  'full-access': 'Full access'
};

/** A project's default chat mode and the ceiling no chat in it may exceed. */
export interface ProjectPermissionPolicy {
  default?: ManagerChatPermissionMode;
  ceiling?: ManagerChatPermissionMode;
}

export function permissionModeRank(mode: ManagerChatPermissionMode): number {
  return PERMISSION_MODES.indexOf(mode);
}

/** The mode a chat runs in: chat > project default > global, capped by the
 * project ceiling. */
export function effectivePermissionMode(
  chat: ManagerChatPermissionMode | null | undefined,
  project: ProjectPermissionPolicy | undefined,
  global: ManagerChatPermissionMode
): ManagerChatPermissionMode {
  const chosen = chat ?? project?.default ?? global;
  const ceiling = project?.ceiling ?? 'full-access';
  return permissionModeRank(chosen) <= permissionModeRank(ceiling) ? chosen : ceiling;
}

/** What a backend cannot honour in a mode, shown next to the mode picker.
 * The server always falls back to the stricter behaviour. Null = honoured. */
export function permissionModeLimitation(backend: string, mode: ManagerChatPermissionMode): string | null {
  if (mode === 'full-access') return null;
  if (backend === 'codex') return CODEX_MODE_NOTE;
  if (backend === 'agy') return 'Agy cannot ask per tool, so its tools are denied in every mode except Full access.';
  if (backend === 'vibe') return 'Vibe cannot ask per tool in Parasaur, so tools that need approval are denied in every mode except Full access.';
  if (backend === 'opencode' || backend === 'hermes' || backend === 'openhands') return 'Parasaur does not set this backend\'s own permissions. It decides each request the backend sends; whether the backend sends one for every tool depends on its own configuration.';
  return null;
}

export type HelperTaskKind = 'chat_title' | 'commit_message' | 'pr_summary' | 'price_table';

/** One explicit helper route for one source account. Missing routes use the
 * source account and an advertised Luna model only when the source is Codex. */
export interface HelperRoutePreference {
  profile: string;
  sourceBackend: string;
  sourceBackendInstance: string | null;
  enabled: boolean;
  backend: string;
  backendInstance: string | null;
  model: string | null;
}

export interface HelperSuggestion {
  kind: HelperTaskKind;
  text: string;
  title?: string;
  body?: string;
  generated: boolean;
  backend: string | null;
  backendInstance: string | null;
  requestedModel: string | null;
  effectiveModel: string | null;
  actualModel: string | null;
  fallbackReason: string | null;
  skippedFiles?: string[];
}

export interface HelperUsageRecord {
  timestamp: number;
  kind: HelperTaskKind;
  profile: string;
  backend: string | null;
  backendInstance: string | null;
  requestedModel: string | null;
  effectiveModel: string | null;
  actualModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  latencyMs: number;
  fallbackReason: string | null;
}

/** Secret-safe GET /api/settings/gateway summary. Credential bytes are
 * available only from the explicit bootstrap-command reveal endpoint. */
export interface GatewaySettingsSummary {
  url: string;
  apiKeyConfigured: boolean;
  enabled: boolean;
  disabledProfiles: string[];
  contextPolicy: MemoryContextPolicy;
  contextPolicies: Record<string, MemoryContextPolicy>;
  degraded: GatewayHealthSummary;
  /** This host's own Tailscale IPv4, best-effort detected -- null if the
   * `tailscale` binary is missing, not logged in, or detection otherwise
   * failed. Used to build an "Add a Node" command a genuinely different
   * machine can reach; the internal `url` above is typically
   * loopback-optimized for this server's own calls, not reachable by
   * anyone else. */
  tailscaleIPv4: string | null;
}

export interface MemoryContextPolicy {
  /** Flush completed project chats after this idle period; defaults to 900 seconds. */
  settleIdleSeconds?: number;
  /** Maximum characters in the complete injected memory envelope per turn. Unset = unlimited. */
  budgetChars?: number;
  /** Eligible memory tiers. Unset/empty = all tiers. */
  tiers?: string[];
}

export interface GatewayHealthSummary {
  captureFailures?: number;
  hookCaptureFailures?: number;
  degraded: boolean;
  lastError: string | null;
  lastFailedAt: number | null;
  lastOkAt: number | null;
}

/** Sensitive response returned only after an explicit authenticated reveal. */
export interface GatewayBootstrapCommand {
  command: string;
}

export interface GatewaySettingsUpdate {
  url?: string | null;
  apiKey?: string | null;
  enabled?: boolean;
  disabledProfiles?: string[];
  contextPolicy?: MemoryContextPolicy;
  contextPolicies?: Record<string, MemoryContextPolicy>;
}

/** Payload for POST /api/manager-chat/settings. Omitted fields are left
 * unchanged server-side. */
export interface ManagerChatSettingsUpdate {
  defaultBackend?: string;
  profileOverrides?: Record<string, string>;
  helperRoutes?: HelperRoutePreference[];
  /** Legacy 'ask'/'bypass' are accepted and stored as supervised/auto.
   * Requires policyRevision. */
  permissionMode?: ManagerChatPermissionMode | 'ask' | 'bypass';
  /** Sets or clears (mode: null) one field of one project's policy.
   * Requires policyRevision. */
  projectPermission?: { profile: string; field: 'default' | 'ceiling'; mode: ManagerChatPermissionMode | null };
  policyRevision?: number;
  dismissLegacyBypassNotice?: true;
  /** Lifts the hold after a lost policy and returns chats with their own
   * mode above Supervised to inheriting. Requires policyRevision. */
  confirmPolicyReviewed?: true;
}

/** A real slash command from the active backend's own command registry
 * (e.g. Hermes's live ACP available-commands list) -- not something GAH
 * invents itself. Powers the "/" palette in Manager Chat. */
export interface ManagerCommandInfo {
  name: string;
  description: string;
  argsHint?: string;
}

/** A real selectable model from the active backend's own ACP session config
 * options -- not a list GAH maintains. An empty list means no model picker
 * for that backend. */
export interface ManagerModelInfo {
  id: string;
  name: string;
  description?: string;
  /** Optional model-specific choices. An empty array explicitly disables effort. */
  reasoningEfforts?: ManagerReasoningEffortInfo[];
}

/** A reasoning-effort choice advertised by the active backend through ACP's
 * `thought_level` session config category. Values are provider-owned. */
export interface ManagerReasoningEffortInfo {
  id: string;
  name: string;
  description?: string;
}

export interface ManagerModelsSummary {
  models: ManagerModelInfo[];
  currentModelId: string | null;
  reasoningEfforts: ManagerReasoningEffortInfo[];
  currentReasoningEffortId: string | null;
  /** Context-window occupancy from ACP's usage_update notification
   * (issue #865) -- only Hermes emits this today. Null for any backend
   * that doesn't, so the UI hides the indicator rather than showing a
   * fake 0/0. */
  contextUsage: { size: number; used: number } | null;
  /** True when the backend runs its bundled SDK binary because the node has
   * no installed CLI (only Claude today, #1507), so the list may not match
   * the CLI's own. Absent means false. */
  bundledRuntime?: boolean;
}

// ---------------------------------------------------------------------------
// Skill bank (issue #963/#964): the central node's versioned skill store.
// A skill is authored/installed once here and bound to any backend/instance
// on any node without touching that provider's own configuration. #964 ships
// the store + /api/skills; #965 resolves bindings per backend instance.
// ---------------------------------------------------------------------------

/** Who may receive a skill: the manager chat, dispatched worker jobs, or
 * both (the default). Issue #1730: the built-in `gah-manager` skill is
 * manager-only, so a worker job never receives the manager's role text. */
export type SkillAudience = 'manager' | 'worker' | 'both';

/** One versioned skill record in the central bank. Multiple versions of the
 * same id coexist; unversioned reads resolve to the newest. */
export interface Skill {
  /** Stable id, e.g. 'gah-manager'. */
  id: string;
  /** Semver-ish version string, e.g. '1.0.0'. */
  version: string;
  displayName: string;
  description: string;
  /** The skill content (markdown text, a prompt file, etc.). */
  content: string;
  /** Declared backend compatibility (e.g. ['hermes', 'codex']). Empty = all
   * backends. Used by #965 to decide which bindings are applicable. */
  backends: string[];
  /** Who may receive this skill. Absent on banks written before #1730 and
   * treated as 'both' — except the built-in 'gah-manager' id, which is
   * always manager-only. */
  audience?: SkillAudience;
  /** Provenance: where the skill came from (e.g. 'docs/gah-manager-skill.md'). */
  source: string;
  createdAt: number;
  updatedAt: number;
}

/** The durable bank file's shape: a flat list of versioned records plus the
 * (still-resolving, #965) binding registry used to refuse deletion of a
 * skill that is in use. */
/** A legacy label follows newest; an object can pin an exact version. */
export type SkillBinding = string | { label: string; version?: string };
export interface SkillSelection { id: string; version?: string }

export interface SkillBankFile {
  skills: Skill[];
  /** skillId -> human-readable binding labels (e.g. 'hermes' or
   * 'hermes:gah'). A skill with bindings cannot be deleted. */
  bindings: Record<string, SkillBinding[]>;
  /** Binding labels that declare a set explicitly. This preserves empty
   * project overrides and distinguishes absent canonical instance sets. */
  bindingOverrides: string[];
}

/** POST /api/skills body: id/version/content are required, everything else
 * is optional and server-defaulted (see apps/server/src/server.ts). */
export interface SkillCreateData {
  id: string;
  version: string;
  displayName?: string;
  description?: string;
  content: string;
  backends?: string[];
  /** Defaults to 'both'. #1730: 'manager' skills never reach worker jobs. */
  audience?: SkillAudience;
  source?: string;
}

export interface SkillSummary {
  id: string;
  version: string;
  displayName: string;
  description: string;
  backends: string[];
  /** Who may receive this skill; the server fills the default 'both'. */
  audience?: SkillAudience;
  source: string;
  /** True when this skill has live bindings (deletion would be refused). */
  bound: boolean;
}

/** The nearest configured scope that supplied the effective skill set. */
export type SkillBindingSource = 'canonical' | 'profile' | 'session';

export interface SkillBindingSummary {
  profile: string;
  backend: string;
  instance: string | null;
  sessionId: string | null;
  source: SkillBindingSource;
  supported: boolean;
  selectedIds: string[];
  observedSkills: { id: string; version: string }[] | null;
  skills: SkillSummary[];
}

export interface SkillBindingUpdate {
  profile: string;
  backend: string;
  instance?: string | null;
  sessionId?: string | null;
  skillIds?: string[];
  /** Exact pins or newest-by-default selections. Replaces skillIds when supplied. */
  bindings?: SkillSelection[];
}

export interface SkillResolution {
  profile: string;
  backend: string;
  instance: string | null;
  sessionId: string | null;
  source: SkillBindingSource;
  skills: Skill[];
}

// ---------------------------------------------------------------------------
// In-app update (issue #989): `gah update --role central --restart-server`
// driven from the dashboard instead of SSH. `inferred_restart` exists
// because the update's own final step restarts this server, which kills the
// updater before it can record its exit code -- see apps/server/src/adminUpdate.ts.
// ---------------------------------------------------------------------------

export interface AdminUpdateCommitInfo {
  hash: string;
  short: string;
  subject: string;
}

export interface AdminUpdatePendingInfo {
  current: AdminUpdateCommitInfo | null;
  latest: AdminUpdateCommitInfo | null;
  commitsBehind: number;
  upToDate: boolean;
}

export type AdminUpdateStatus = 'idle' | 'running' | 'success' | 'failed' | 'inferred_restart';

export interface AdminUpdateState {
  status: AdminUpdateStatus;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  pid: number | null;
  output: string;
  /** Issue #1416: which install path this run used -- `release` (download
   * published artifacts, no rebuild) or `source` (git pull + rebuild).
   * Absent on states written by pre-#1416 servers. */
  mode?: 'release' | 'source' | null;
}

// ---------------------------------------------------------------------------
// Release channel (issue #1416): a green merge to main publishes a
// prerelease "edge" build; central compares its own version against the
// channel's latest so the dashboard can show "Update available · vX → vY"
// without rebuilding from source.
// ---------------------------------------------------------------------------

export type ReleaseChannel = 'edge' | 'stable';

export interface ReleaseChannelStatus {
  channel: ReleaseChannel;
  current_version: string;
  latest_version: string | null;
  current_commit?: string | null;
  latest_commit?: string | null;
  /** How the published edge commit relates to the installed build at the same version. */
  revision_comparison?: 'ahead' | 'behind' | 'identical' | 'diverged' | 'unknown';
  /** A release can publish desktop assets without a server installer. */
  installable?: boolean;
  pinned?: boolean;
  update_available: boolean;
  release_url: string | null;
  published_at: string | null;
  /** The release's own notes/changelog body, bounded by the server. */
  notes: string;
}

/** Exact work-item scope of a paid-route request or existing operator grant. */
export interface PaidRouteApproval {
  profile: string;
  work_id: string;
  backend: string;
  backend_instance: string | null;
  model: string | null;
  approved: boolean;
  requested: boolean;
}
export type PaidRouteScope = Pick<PaidRouteApproval, 'profile' | 'work_id' | 'backend' | 'backend_instance' | 'model'>;

/** A coding-agent CLI running on this device outside the factory
 * (GET /api/device-agents). Only the tool, where it runs and since when:
 * never its command line, which can carry a prompt. */
export interface DeviceAgent {
  pid: number;
  /** The CLI: claude, codex, gemini, opencode, vibe… */
  tool: string;
  /** Working directory, when the process lets us read it. */
  cwd: string | null;
  /** ISO start time, when known. */
  started_at: string | null;
  /** The model named on its command line (`--model`), when it names one. */
  model?: string | null;
  /** The conversation's own title, when the tool records one. Never prompt text. */
  title?: string | null;
  /** ISO time the conversation's transcript was last written: recent means working, old means idle. */
  last_activity_at?: string | null;
}

export interface DeviceAgentsSnapshot {
  /** False where this host cannot list processes (anything but Linux for now). */
  supported: boolean;
  generated_at: string;
  /** Agents running outside every factory worktree. */
  agents: DeviceAgent[];
  /** Agents the factory started, in its worktrees. A running dispatch has no
   * ledger entry yet, so this is the only place its backend shows. */
  factory_agents: DeviceAgent[];
}

/** One step of a running factory job, read from its backend output log. */
export interface FactoryRunEvent {
  /** message: the agent speaking; command: a shell command or tool call;
   * file_change: files it edited; raw: a line this view does not understand. */
  kind: 'message' | 'command' | 'file_change' | 'raw';
  text: string;
  /** A command's output so far, tail only. */
  output?: string | null;
  status?: 'running' | 'completed' | 'failed' | null;
  exit_code?: number | null;
}

/** GET /api/factory-runs/:runId/output. Read-only; poll with `next` as `after`. */
export interface FactoryRunOutput {
  /** False when no running loop on this node has that run's log open. */
  found: boolean;
  attempt: number | null;
  /** Which of the run's logs `next` is an offset into; pass it back as `log`. */
  log: string | null;
  /** Byte offset to pass as `after` next time. */
  next: number;
  /** True when earlier output was skipped to keep the first read bounded. */
  truncated: boolean;
  events: FactoryRunEvent[];
}

/** One model doing one kind of job, measured from the ledger
 * (GET /api/report/roles). Rates are fractions 0..1; null means no sample. */
export interface RoleModelMetrics {
  role: string;
  backend: string;
  backend_instance: string | null;
  model: string | null;
  /** Ledger entries for this role and model that were real attempts (harness errors excluded). */
  attempts: number;
  /** Entries the harness failed before the model ran (capacity, admission): not the model's doing. */
  harness_errors: number;
  /** Attempts that produced a pull request that was not sent back by review. */
  delivered: number;
  delivered_rate: number | null;
  /** Wilson lower bound of delivered_rate at 95%: what the rate is at least, given the sample. */
  delivered_rate_low: number | null;
  validation_ran: number;
  validation_passed: number;
  validation_pass_rate: number | null;
  /** Of this model's pull requests that were reviewed, the share approved on first review. */
  reviewed: number;
  approved_first_review: number;
  first_review_acceptance: number | null;
  /** Attempts with a token count; tokens are the cost measure when dollars are unknown. */
  measured: number;
  total_tokens: number | null;
  tokens_per_attempt: number | null;
  tokens_per_delivered: number | null;
  total_cost_usd: number | null;
  cost_per_delivered_usd: number | null;
  /** What the measured tokens would cost at the provider's published API
   * price: an equivalent, not a bill (subscriptions are flat-rate). Null when
   * no price is known for the model or no attempt recorded a token breakdown. */
  api_equivalent_usd: number | null;
  api_equivalent_per_delivered_usd: number | null;
  /** Attempts the equivalent covers, and the price row it used. */
  priced: number;
  priced_as: string | null;
  median_duration_seconds: number | null;
  /** Reviewers only: verdicts given, blocking findings per review, and how
   * the verdicts held up (a NEEDS_FIX followed by a passing fix, an APPROVE
   * whose PR later needed a fix). */
  review_verdicts: [string, number][];
  blocking_findings_per_review: number | null;
  verdicts_vindicated: number;
  verdicts_overturned: number;
  confidence: 'none' | 'low' | 'medium' | 'high';
}

export interface RoleBestFit {
  role: string;
  /** Ranked best first by delivered_rate_low, then fewer tokens per delivered PR. */
  ranking: { backend: string; backend_instance: string | null; model: string | null; score: number; attempts: number; confidence: RoleModelMetrics['confidence'] }[];
}

export interface RoleMetricsReport {
  since: string;
  profile: string | null;
  entries: number;
  /** Entries that were not attempts by a model: holds, releases, tombstones. */
  skipped: number;
  harness_errors: number;
  cells: RoleModelMetrics[];
  best_fit: RoleBestFit[];
  /** Configured model aliases (`sonnet`) and the model the backend last
   * reported actually running for them, from the whole ledger. */
  model_aliases: { backend: string; alias: string; model: string }[];
}

/** A model's published API price in US dollars per million tokens. */
export interface ModelPrice {
  provider: string;
  /** The model as the provider's pricing page names it. */
  model: string;
  input: number;
  output: number;
  /** Reading a cached prompt prefix; null when the page lists none. */
  cached_input: number | null;
  cache_write: number | null;
  source_url: string;
  /** When this row last changed (or was first seen). */
  changed_at: string;
}

export interface ModelPriceChange {
  at: string;
  provider: string;
  model: string;
  field: 'input' | 'output' | 'cached_input' | 'cache_write' | 'added' | 'removed';
  from: number | null;
  to: number | null;
}

export interface ModelPriceSourceStatus {
  provider: string;
  url: string;
  checked_at: string | null;
  ok: boolean;
  /** table: read from the page's own price table; helper_model: a table was
   * not found and the low-cost helper model extracted the rows. */
  method: 'table' | 'helper_model' | null;
  rows: number;
  error: string | null;
}

/** GET /api/model-prices. */
export interface ModelPriceBook {
  checked_at: string | null;
  sources: ModelPriceSourceStatus[];
  prices: ModelPrice[];
  /** Newest first, bounded. */
  history: ModelPriceChange[];
}
