use super::{
    route_state_fingerprint, suppress_recent_capacity_deferrals, update_parallel_refill_budget,
};
use crate::controller::recovery::retain_snapshot_candidates;
use crate::models::AvailableTicket;
use std::collections::HashSet;

fn controller_config() -> crate::config::GahConfig {
    toml::from_str(
        r#"
[profiles.real]
display_name = "Real"
repo_id = "real"
provider = "github"
repo = "owner/real"
local_path = "/tmp/real"
artifact_root = "/tmp/real-artifacts"
default_target_branch = "main"
"#,
    )
    .unwrap()
}

fn empty_snapshot() -> crate::status::StatusSnapshot {
    crate::status::StatusSnapshot {
        schema_version: 1,
        review_contract_version: crate::ledger::CURRENT_REVIEW_CONTRACT_VERSION,
        generated_at: "2026-07-17T00:00:00Z".into(),
        profile: crate::status::ProfileIdentity {
            profile: "real".into(),
            display_name: "Real".into(),
            repo_id: "real".into(),
            provider: "github".into(),
            local_path: "/tmp/real".into(),
            default_target_branch: "main".into(),
            merge_policy: crate::config::MergePolicy::default(),
            max_fix_attempts_per_mr: 2,
            max_implementation_failures_per_ticket: 8,
            max_open_managed_mrs: 1,
            issue_intake_policy: crate::models::IssueIntakePolicy {
                mode: "canonical_autonomous_only".into(),
                canonical_autonomous_label: "exec:autonomous".into(),
                trusted_human_authors: vec![],
                trusted_bot_authors: vec![],
                github_issue_author_allowlist: vec![],
            },
        },
        observations: crate::status::Observations {
            sync: crate::status::ObservationStatus { status: "ok" },
            availability: crate::status::ObservationStatus { status: "ok" },
            ledger: crate::status::ObservationStatus { status: "ok" },
        },
        merge_requests: vec![],
        availability: vec![],
        recent_ledger: None,
        constraints: vec![],
        blockers: vec![],
        blocked_work_items: vec![],
        issue_intake_rejections: vec![],
        dependency_blockers: vec![],
        errors: vec![],
        available_tickets: vec![],
        work_waypoint_evidence: Default::default(),
        running_workers: Vec::new(),
        active_claims: vec![],
        pm_parent_states: vec![],
        pm_decomposition_attempt_counts: std::collections::HashMap::new(),
        pm_max_attempts: 2,
        fix_attempt_counts: std::collections::HashMap::new(),
        merge_attempt_counts: std::collections::HashMap::new(),
        review_held_work_ids: std::collections::HashSet::new(),
        publishing_allow_pr: true,
        generated_artifact_deny_patterns: vec![],
        max_parallel_workers: 1,
        worker_limits: Default::default(),
        open_managed_mr_count: 0,
        inflight_implementation_count: 0,
        implementation_intake_paused: false,
        spend_budget: None,
        backend_configured: std::collections::HashMap::new(),
        backend_instances: vec![],
        export_health: Default::default(),
        skill_inventory: Vec::new(),
    }
}

fn available_ticket(work_id: &str) -> AvailableTicket {
    AvailableTicket {
        ticket_path: work_id.trim_start_matches('#').into(),
        work_id: Some(work_id.into()),
        normalized_work_identity: crate::work_claim::normalize_work_identity(work_id),
        source: crate::models::CandidateSource::LegacyTicket,
        execution_policy: crate::models::CandidateExecutionPolicy {
            intake_mode: "canonical_autonomous_only".into(),
            explicit_autonomy_required: true,
            autonomous_metadata_present: true,
            dispatchable_now: true,
            exclusion_reason_code: None,
            exclusion_reason: None,
        },
        title: Some(format!("Work {work_id}")),
        has_active_mr: false,
        priority: crate::models::TicketPriority::Unspecified,
        prior_attempt_count: 0,
        genuine_agent_failure_count: 0,
        last_failure_class: None,
        recommended_backend: None,
        recommended_model: None,
        human_required: false,
        human_required_reason_code: None,
        has_active_claim: false,
    }
}

fn native_args(work_id: &str) -> crate::dispatch::DispatchArgs {
    serde_json::from_value(serde_json::json!({
        "profile":"real","mode":"fix","backend":"auto","target":"docs/ticket.md",
        "current_branch":false,"dry_run":false,"retries":2,"allow_draft_fail":false,
        "prod":false,"issue_intake_override":false,"allow_unknown_red_baseline":false,
        "escalate":false,"skip_validation_gate":false,"dispatch_reason":"initial",
        "work_id":work_id,"run_id":uuid::Uuid::new_v4().to_string()
    }))
    .unwrap()
}

fn needs_fix_mr(work_id: &str) -> crate::sync::SyncMrJson {
    crate::sync::SyncMrJson {
        profile: None,
        branch: format!("gah/{work_id}"),
        work_id: Some(work_id.into()),
        id: Some(work_id.trim_start_matches('#').into()),
        url: Some(format!("https://gitlab.example/mr/{work_id}")),
        state: Some("opened".into()),
        draft: true,
        merge_status: Some("can_be_merged".into()),
        merged: false,
        merged_at: None,
        ci_passed: false,
        ci_pending: false,
        title: Some(format!("Repair {work_id}")),
        effective_backend: None,
        effective_model: None,
        review_verdict: Some("NEEDS_FIX".into()),
        review_gate_reason: None,
        merge_review_block_reason: None,
        last_reviewed_head: None,
        source_sha: None,
        merge_commit_sha: None,
        review_contract_version: crate::ledger::REVIEW_CONTRACT_VERSION,
        review_generation: None,
        review_generation_status: None,
        classification: "NEEDS_FIX".into(),
        recommended_action: crate::sync::RecommendedAction::ReuseBranch,
    }
}

fn needs_review_mr(work_id: &str) -> crate::sync::SyncMrJson {
    let mut mr = needs_fix_mr(work_id);
    mr.review_verdict = None;
    mr.classification = "NEEDS_REVIEW".into();
    mr.recommended_action = crate::sync::RecommendedAction::RunReview;
    mr
}

fn capacity_event(work_id: &str, details: &str) -> crate::events::ControllerEvent {
    crate::events::ControllerEvent {
        timestamp: time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap(),
        event_type: "dispatch_finished".into(),
        profile: Some("real".into()),
        work_id: Some(work_id.into()),
        run_id: Some(format!("capacity-{work_id}")),
        reason_code: None,
        review_contract_version: Some(crate::ledger::CURRENT_REVIEW_CONTRACT_VERSION),
        details: details.into(),
        remediation_plan: None,
        skipped: Vec::new(),
        central_claim: None,
    }
}

#[test]
fn capacity_deferred_github_ticket_does_not_starve_another_ticket() {
    let cfg = controller_config();
    let mut snapshot = empty_snapshot();
    snapshot.available_tickets = vec![available_ticket("#155"), available_ticket("#200")];
    let events = vec![capacity_event(
        "#155",
        "dispatch_ticket: deferred_capacity: unchanged routes",
    )];

    suppress_recent_capacity_deferrals(&cfg, &mut snapshot, &events, &[], "real", "real");

    assert_eq!(snapshot.available_tickets.len(), 1);
    assert_eq!(
        snapshot.available_tickets[0].work_id.as_deref(),
        Some("#200")
    );
    assert_eq!(super::decide_next_action(&snapshot).work_id(), Some("#200"));
}

#[test]
fn capacity_deferred_gitlab_mr_does_not_starve_another_repair() {
    let mut cfg = controller_config();
    cfg.profiles.get_mut("real").unwrap().provider = "gitlab".into();
    let mut snapshot = empty_snapshot();
    snapshot.profile.provider = "gitlab".into();
    snapshot.merge_requests = vec![needs_fix_mr("#155"), needs_fix_mr("#200")];
    let events = vec![capacity_event(
        "#155",
        "fix_existing: deferred_capacity: all subscription routes unavailable",
    )];

    suppress_recent_capacity_deferrals(&cfg, &mut snapshot, &events, &[], "real", "real");

    assert_eq!(snapshot.merge_requests.len(), 1);
    assert_eq!(snapshot.merge_requests[0].work_id.as_deref(), Some("#200"));
    assert_eq!(super::decide_next_action(&snapshot).work_id(), Some("#200"));
}

#[test]
fn permanent_native_route_refusal_gates_only_that_work_item() {
    let (tmp, mut cfg) = crate::ledger::test_util::test_config();
    cfg.defaults.artifact_root = tmp.path().display().to_string();
    let mut profile = crate::ledger::test_util::profile();
    profile.artifact_root = tmp.path().display().to_string();
    cfg.profiles.insert("real".into(), profile);
    let args = native_args("#155");
    let refusal = crate::routing::RouteError::NoEligibleBackend {
        preferred_backend: "codex".into(),
        preferred_model: Some("fixture-model".into()),
        skipped: vec![crate::routing::SkippedBackend {
            backend: "codex".into(),
            backend_instance: Some("work".into()),
            model: Some("fixture-model".into()),
            reason: "already_attempted_after_capability_failure".into(),
            unavailable_until: None,
        }],
        earliest_reset: None,
    };

    let outcome = super::native_refusal::record_terminal_refusal(
        &cfg,
        &args,
        "dispatch_ticket",
        Some("#155"),
        &refusal,
    )
    .unwrap()
    .unwrap();

    assert!(outcome.starts_with("Blocked dispatch_ticket: "));
    assert!(outcome.contains("already_attempted_after_capability_failure"));
    let entries = crate::ledger::read_entries(&cfg).unwrap();
    let gate = crate::ledger::effective_human_gate_from_entries(&entries, "real", "repo", "#155")
        .expect("permanent routing refusal must become a durable item gate");
    assert_eq!(gate.reason_code.as_deref(), Some("route_unavailable"));
    assert!(gate
        .message
        .as_deref()
        .is_some_and(|message| message.contains("already_attempted_after_capability_failure")));
    assert_eq!(
        gate.routing_diagnostics.unwrap().candidates[0]
            .skip_reason
            .as_deref(),
        Some("already_attempted_after_capability_failure")
    );
    let events = crate::events::read_events(&cfg).unwrap();
    assert!(events.iter().any(|event| {
        event.event_type == crate::events::EventType::HumanRequired.as_str()
            && event.work_id.as_deref() == Some("#155")
            && event.skipped[0].reason == "already_attempted_after_capability_failure"
    }));
    assert!(!events
        .iter()
        .any(|event| { event.event_type == crate::events::EventType::WorkDeferred.as_str() }));

    let mut snapshot = empty_snapshot();
    let mut refused = available_ticket("#155");
    refused.human_required =
        crate::ledger::effective_human_gate_from_entries(&entries, "real", "repo", "#155")
            .is_some();
    snapshot.available_tickets = vec![refused, available_ticket("#200")];
    assert_eq!(super::decide_next_action(&snapshot).work_id(), Some("#200"));
}

/// A central-role config whose dispatches take the native path.
fn native_config(extra_profile_toml: &str) -> (tempfile::TempDir, crate::config::GahConfig) {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("cfg.toml");
    std::fs::write(
        &path,
        format!(
            r#"
[defaults]
artifact_root = "{root}"
node_role = "central"
registry_central_url = "http://central.invalid"

[profiles.real]
display_name = "Real"
repo_id = "repo"
provider = "github"
repo = "owner/real"
local_path = "/tmp/real"
artifact_root = "{root}"
default_target_branch = "main"
{extra_profile_toml}
"#,
            root = tmp.path().display()
        ),
    )
    .unwrap();
    let cfg = crate::config::load(Some(path.to_str().unwrap())).unwrap();
    assert!(super::native_dispatch::enabled(&cfg).unwrap());
    (tmp, cfg)
}

fn ticket_action(work_id: &str) -> crate::controller::NextAction {
    crate::controller::NextAction::DispatchTicket {
        work_id: Some(work_id.into()),
        ticket_path: work_id.trim_start_matches('#').into(),
        recommended_backend: None,
        recommended_model: None,
        reason: "test".into(),
    }
}

fn admitted_args(action: &crate::controller::NextAction) -> crate::dispatch::DispatchArgs {
    let mut args = native_args(action.work_id().unwrap());
    args.route_admission = Some(crate::controller::RouteNodeAdmission::single_worker(
        action.clone(),
        Default::default(),
    ));
    args
}

fn no_route(reasons: &[&str]) -> crate::routing::RouteError {
    crate::routing::RouteError::NoEligibleBackend {
        preferred_backend: "codex".into(),
        preferred_model: None,
        skipped: reasons
            .iter()
            .map(|reason| crate::routing::SkippedBackend {
                backend: "codex".into(),
                backend_instance: Some("worker-a".into()),
                model: None,
                reason: (*reason).into(),
                unavailable_until: None,
            })
            .collect(),
        earliest_reset: None,
    }
}

fn offered(phase: &str) -> super::native_dispatch::Offered {
    super::native_dispatch::Offered {
        run_id: "adopted-run".into(),
        detail: format!("native run adopted-run on worker worker-a: {phase}"),
        phase: phase.into(),
    }
}

fn effective_gate(cfg: &crate::config::GahConfig, work_id: &str) -> Option<String> {
    crate::ledger::effective_human_gate_from_entries(
        &crate::ledger::read_entries(cfg).unwrap(),
        "real",
        "repo",
        work_id,
    )
    .map(|gate| gate.reason_code.unwrap_or_default())
}

/// Select the action the way the loop does (stuck-loop check, then the
/// decision event), then submit it with the given central answer.
fn select_and_submit(
    cfg: &crate::config::GahConfig,
    action: &crate::controller::NextAction,
    answer: impl FnOnce() -> anyhow::Result<super::native_dispatch::Offered>,
) -> String {
    let entries = crate::ledger::read_entries(cfg).unwrap();
    let reset_after = action.work_id().and_then(|work_id| {
        super::latest_stuck_loop_reset_timestamp(&entries, "real", "repo", work_id)
    });
    assert_eq!(
        crate::controller::recovery::read_stuck_loop(cfg, "real", action, reset_after, None)
            .unwrap(),
        None,
        "selection must reach submit without tripping the stuck-loop gate"
    );
    crate::controller::recovery::record_action_events(cfg, "real", action, action, None).unwrap();
    super::run_dispatch_and_record_with_submit(
        cfg,
        action.kind(),
        action.work_id(),
        &admitted_args(action),
        |_, _| answer(),
    )
    .unwrap()
    .unwrap()
}

fn backed_off(cfg: &crate::config::GahConfig, work_id: &str, after: time::Duration) -> bool {
    super::recently_capacity_deferred_work_ids(
        &crate::events::read_events(cfg).unwrap(),
        &crate::ledger::read_entries(cfg).unwrap(),
        "real",
        "repo",
        crate::clock::now_utc() + after,
        None,
    )
    .contains(work_id)
}

#[test]
fn temporary_native_refusals_never_strand_work_after_the_worker_recovers() {
    let (_tmp, cfg) = native_config("");
    let action = ticket_action("#155");
    // A logged-out worker, a disabled instance and a catalog timeout each clear by themselves.
    for reasons in [
        &["backend-wide: authentication_error"][..],
        &["backend instance disabled"],
        &[crate::routing::BACKEND_NOT_READY],
        &[
            "worker_catalog_unavailable",
            "already_attempted_after_capability_failure",
        ],
        &["backend-wide: authentication_error"],
    ] {
        let outcome = select_and_submit(&cfg, &action, || Err(no_route(reasons).into()));
        assert!(outcome.starts_with("Deferred item "), "{outcome}");
        assert!(backed_off(&cfg, "#155", time::Duration::minutes(1)));
    }
    assert_eq!(effective_gate(&cfg, "#155"), None);

    // The worker signs back in: once the backoff ends the item is selected and handed off.
    assert!(!backed_off(&cfg, "#155", time::Duration::minutes(6)));
    let outcome = select_and_submit(&cfg, &action, || Ok(offered("reserved")));
    assert_eq!(
        outcome,
        "Deferred dispatch_ticket: native run adopted-run on worker worker-a: reserved"
    );
    assert_eq!(effective_gate(&cfg, "#155"), None);
}

#[test]
fn an_empty_worker_registry_notifies_once_and_never_gates_an_item() {
    let tmp = tempfile::tempdir().unwrap();
    let notified = tmp.path().join("notified");
    let (_root, cfg) = native_config(&format!(
        "notify_command = \"cat >> '{}'\"",
        notified.display()
    ));
    let empty = || {
        let error = no_route(&["no_registered_worker"]);
        Err(error.into())
    };
    for work_id in ["#155", "#155", "#200", "#155"] {
        let outcome = select_and_submit(&cfg, &ticket_action(work_id), empty);
        assert!(outcome.starts_with("Deferred item "), "{outcome}");
    }
    assert_eq!(effective_gate(&cfg, "#155"), None);
    assert_eq!(effective_gate(&cfg, "#200"), None);
    let notices = std::fs::read_to_string(&notified).unwrap_or_default();
    assert_eq!(
        notices.matches("no_registered_worker").count(),
        1,
        "{notices}"
    );

    // A worker registers: once the backoff ends the item is handed off.
    assert!(!backed_off(&cfg, "#155", time::Duration::minutes(6)));
    let outcome = select_and_submit(&cfg, &ticket_action("#155"), || Ok(offered("reserved")));
    assert!(outcome.contains("native run adopted-run"), "{outcome}");
}

#[test]
fn a_cancelled_start_cooldown_is_journaled_against_the_cancelled_run() {
    let (_tmp, cfg) = native_config("");
    let cancelled_run = uuid::Uuid::new_v4().to_string();
    let body = serde_json::json!({
        "reason": "cooling down",
        "run_id": cancelled_run,
        "route_error": {
            "kind": "no_eligible_backend",
            "preferred_backend": "codex",
            "preferred_model": null,
            "skipped": [{"backend": "codex", "backend_instance": "worker-a", "model": null,
                "reason": "native_start_cancelled", "unavailable_until": "2099-01-01T00:00:00Z"}],
            "earliest_reset": "2099-01-01T00:00:00Z"
        }
    });
    let error = super::native_dispatch::route_refusal(&serde_json::to_vec(&body).unwrap()).unwrap();
    let action = ticket_action("#155");
    let args = admitted_args(&action);
    assert_ne!(args.run_id.as_deref(), Some(cancelled_run.as_str()));
    let outcome = super::native_dispatch::record_outcome(
        &cfg,
        "dispatch_ticket",
        Some("#155"),
        &args,
        Err(error),
    )
    .unwrap()
    .unwrap();
    assert!(outcome.starts_with("Deferred item "), "{outcome}");
    let events = crate::events::read_events(&cfg).unwrap();
    assert_eq!(
        events.last().unwrap().run_id.as_deref(),
        Some(cancelled_run.as_str())
    );
    assert!(backed_off(&cfg, "#155", time::Duration::minutes(60)));
}

#[test]
fn untyped_native_refusals_escalate_only_after_three_in_a_row() {
    let (_tmp, cfg) = native_config("");
    let action = ticket_action("#155");
    let untyped = || {
        Err(anyhow::anyhow!(
            "Central native reserve unconfirmed (HTTP 409)"
        ))
    };
    for _ in 0..2 {
        assert!(select_and_submit(&cfg, &action, untyped).starts_with("Deferred item "));
    }
    // A confirmed handoff in between ends the streak.
    select_and_submit(&cfg, &action, || Ok(offered("reserved")));
    for _ in 0..2 {
        assert!(select_and_submit(&cfg, &action, untyped).starts_with("Deferred item "));
    }
    assert_eq!(effective_gate(&cfg, "#155"), None);
    let outcome = super::run_dispatch_and_record_with_submit(
        &cfg,
        action.kind(),
        action.work_id(),
        &admitted_args(&action),
        |_, _| untyped(),
    )
    .unwrap()
    .unwrap();
    assert!(outcome.starts_with("Blocked "), "{outcome}");
    assert_eq!(
        effective_gate(&cfg, "#155").as_deref(),
        Some("native_handoff_unconfirmed")
    );
}

#[test]
fn releasing_unconfirmed_native_handoff_allows_the_next_selection_to_submit() {
    let (_tmp, cfg) = native_config("");
    let work_id = "#155";
    let action = ticket_action(work_id);
    for expected in ["Deferred item ", "Deferred item ", "Blocked "] {
        let outcome = select_and_submit(&cfg, &action, || {
            Err(anyhow::anyhow!(
                "Central native reserve unconfirmed (HTTP 409)"
            ))
        });
        assert!(outcome.starts_with(expected), "{outcome}");
    }
    assert_eq!(
        effective_gate(&cfg, work_id).as_deref(),
        Some("native_handoff_unconfirmed")
    );

    let profile = crate::config::get_profile(&cfg, "real").unwrap();
    let release = crate::ledger::LedgerEntry::new_route_gate_release("real", profile, work_id);
    crate::ledger::append(&cfg, &release).unwrap();
    assert_eq!(effective_gate(&cfg, work_id), None);

    let outcome = select_and_submit(&cfg, &action, || Ok(offered("reserved")));
    assert!(outcome.contains("native run adopted-run"), "{outcome}");
}

#[test]
fn native_approval_gate_holds_although_the_coordinator_could_run_the_free_route() {
    let candidates = r#"claude_path = "/bin/sh"
opencode_path = "/bin/sh"

[[profiles.real.routing.improve_candidates]]
backend = "claude"
model = "sonnet"
priority = 0
included_in_quota = true

[[profiles.real.routing.improve_candidates]]
backend = "opencode"
model = "nous/glm-5.2"
priority = 10
requires_approval = true
"#;
    let (tmp, cfg) = native_config(candidates);
    let _availability =
        crate::test_support::AvailabilityEnvGuard::set(tmp.path().join("availability.json"));
    let mut mr = needs_fix_mr("#155");
    mr.review_generation = Some("generation-1".into());
    let action = crate::controller::NextAction::FixMr {
        work_id: Some("#155".into()),
        branch: mr.branch.clone(),
        mr_url: None,
        review_generation: Some("generation-1".into()),
        reason: "test".into(),
    };
    let mut args = admitted_args(&action);
    args.mode = "fix".into();
    args.dispatch_reason = Some("post_review_repair".into());
    args.existing_branch = Some(mr.branch.clone());
    args.expected_review_generation = Some("generation-1".into());
    // The worker cannot run claude, so the central asks to approve the paid route.
    let approval = crate::routing::RouteError::ApprovalRequired {
        backend: "opencode".into(),
        backend_instance: None,
        model: Some("nous/glm-5.2".into()),
        skipped: vec![crate::routing::SkippedBackend {
            backend: "claude".into(),
            backend_instance: Some("claude".into()),
            model: Some("sonnet".into()),
            reason: "backend CLI not installed".into(),
            unavailable_until: None,
        }],
    };
    for _ in 0..2 {
        let outcome = super::run_dispatch_and_record_with_submit(
            &cfg,
            "fix_mr",
            Some("#155"),
            &args,
            |_, _| Err(approval.clone().into()),
        )
        .unwrap()
        .unwrap();
        assert!(outcome.starts_with("Blocked "), "{outcome}");
    }

    let entries = crate::ledger::read_entries(&cfg).unwrap();
    assert_eq!(entries.len(), 1, "the gate is written once");
    let mut snapshot = empty_snapshot();
    crate::status::project_effective_mr_gates(
        &cfg,
        "real",
        &cfg.profiles["real"],
        &entries,
        std::slice::from_ref(&mr),
        &mut snapshot.blocked_work_items,
    );
    assert_eq!(
        snapshot.blocked_work_items[0].reason_code.as_deref(),
        Some("policy_approval")
    );
    snapshot.merge_requests = vec![mr, needs_fix_mr("#200")];
    assert_eq!(super::decide_next_action(&snapshot).work_id(), Some("#200"));
}

#[test]
fn refused_repair_consumes_no_repair_attempt_or_issue_budget() {
    let (_tmp, cfg) = native_config("");
    let mut mr = needs_fix_mr("#155");
    mr.review_generation = Some("generation-1".into());
    let action = crate::controller::NextAction::FixMr {
        work_id: Some("#155".into()),
        branch: mr.branch.clone(),
        mr_url: None,
        review_generation: Some("generation-1".into()),
        reason: "test".into(),
    };
    let mut args = admitted_args(&action);
    args.dispatch_reason = Some("post_review_repair".into());
    args.existing_branch = Some(mr.branch.clone());
    args.expected_review_generation = Some("generation-1".into());
    let profile = &cfg.profiles["real"];
    let mut repair =
        crate::ledger::LedgerEntry::new("real", profile, "codex", "fix", "x", None, None);
    repair.work_id = Some("#155".into());
    repair.branch = Some(mr.branch.clone());
    repair.dispatch_reason = Some("post_review_repair".into());
    repair.review_contract_version = Some(crate::ledger::CURRENT_REVIEW_CONTRACT_VERSION);
    repair.review_generation = Some("generation-1".into());
    repair.attempts_started = Some(1);
    crate::ledger::append(&cfg, &repair).unwrap();

    let outcome =
        super::run_dispatch_and_record_with_submit(&cfg, "fix_mr", Some("#155"), &args, |_, _| {
            Err(no_route(&["already_attempted_after_capability_failure"]).into())
        })
        .unwrap()
        .unwrap();
    assert!(outcome.starts_with("Blocked "), "{outcome}");

    let entries = crate::ledger::read_entries(&cfg).unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(
        crate::sync::count_current_fix_attempts_for_mrs(&entries, "real", "repo", &[mr])
            .values()
            .sum::<usize>(),
        1
    );
    assert_eq!(
        crate::dispatch::issue_budget_usages(&entries, "real", profile)["#155"].attempts,
        1
    );
}

#[test]
fn route_gate_release_does_not_reset_retry_backoff() {
    let now = time::OffsetDateTime::parse(
        "2026-07-17T08:10:00Z",
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap();
    let deferred = crate::events::ControllerEvent {
        timestamp: "2026-07-17T08:09:00Z".into(),
        event_type: crate::events::EventType::DispatchFinished
            .as_str()
            .to_string(),
        details: "fix_existing: deferred_capacity: claude/sonnet busy".into(),
        profile: Some("sportsball".into()),
        work_id: Some("#155".into()),
        run_id: Some("deferred-run".into()),
        review_contract_version: Some(crate::ledger::CURRENT_REVIEW_CONTRACT_VERSION),
        reason_code: None,
        remediation_plan: None,
        skipped: Vec::new(),
        central_claim: None,
    };
    let mut profile = crate::ledger::test_util::profile();
    profile.repo_id = "sportsball".into();
    let mut release =
        crate::ledger::LedgerEntry::new_route_gate_release("sportsball", &profile, "#155");
    release.timestamp = "2026-07-17T08:09:30Z".into();

    assert!(super::recently_capacity_deferred_work_ids(
        &[deferred],
        &[release],
        "sportsball",
        "sportsball",
        now,
        None,
    )
    .contains("#155"));
}

#[test]
fn shared_native_dispatch_boundary_routes_permanent_temporary_and_unknown_refusals() {
    let (tmp, mut cfg) = crate::ledger::test_util::test_config();
    cfg.defaults.artifact_root = tmp.path().display().to_string();
    cfg.defaults.node_role = crate::node_role::NodeRole::Central;
    cfg.defaults.registry_central_url = Some("http://central".into());
    let mut profile = crate::ledger::test_util::profile();
    profile.artifact_root = tmp.path().display().to_string();
    cfg.profiles.insert("real".into(), profile);
    let mut args = native_args("#155");
    args.route_admission = Some(crate::controller::RouteNodeAdmission::single_worker(
        crate::controller::NextAction::Retry {
            work_id: "#155".into(),
            ticket_path: "155".into(),
            reason: "test".into(),
        },
        Default::default(),
    ));

    let permanent = crate::routing::RouteError::NoEligibleBackend {
        preferred_backend: "codex".into(),
        preferred_model: Some("fixture-model".into()),
        skipped: vec![crate::routing::SkippedBackend {
            backend: "codex".into(),
            backend_instance: Some("work".into()),
            model: Some("fixture-model".into()),
            reason: "already_attempted_after_capability_failure".into(),
            unavailable_until: None,
        }],
        earliest_reset: None,
    };
    let outcome = super::run_dispatch_and_record_with_submit(
        &cfg,
        "dispatch_ticket",
        Some("#155"),
        &args,
        |_, _| Err(anyhow::Error::new(permanent)),
    )
    .unwrap()
    .unwrap();
    assert!(outcome.starts_with("Blocked "));
    assert!(crate::ledger::effective_human_gate_from_entries(
        &crate::ledger::read_entries(&cfg).unwrap(),
        "real",
        "repo",
        "#155"
    )
    .is_some());

    let fleet_unavailable = crate::routing::RouteError::NoEligibleBackend {
        preferred_backend: "codex".into(),
        preferred_model: Some("fixture-model".into()),
        skipped: vec![crate::routing::SkippedBackend {
            backend: "codex".into(),
            backend_instance: Some("work".into()),
            model: Some("fixture-model".into()),
            reason: "authentication_error".into(),
            unavailable_until: None,
        }],
        earliest_reset: None,
    };
    let outcome = super::native_dispatch::record_outcome(
        &cfg,
        "dispatch_ticket",
        Some("#200"),
        &native_args("#200"),
        Err(anyhow::Error::new(fleet_unavailable)),
    )
    .unwrap()
    .unwrap();
    assert!(outcome.starts_with("Deferred item "));
    assert!(crate::ledger::effective_human_gate_from_entries(
        &crate::ledger::read_entries(&cfg).unwrap(),
        "real",
        "repo",
        "#200"
    )
    .is_none());

    let outcome = super::native_dispatch::record_outcome(
        &cfg,
        "dispatch_ticket",
        None,
        &native_args("#300"),
        Err(anyhow::anyhow!(
            "Central native service credential unavailable"
        )),
    )
    .unwrap()
    .unwrap();
    assert!(outcome.starts_with("Deferred item "));
    assert!(!outcome.starts_with("Error:"));
}

#[test]
fn unconfirmed_native_handoff_escalates_after_three_without_resetting_stuck_loop() {
    let (tmp, mut cfg) = crate::ledger::test_util::test_config();
    cfg.defaults.artifact_root = tmp.path().display().to_string();
    let mut profile = crate::ledger::test_util::profile();
    profile.artifact_root = tmp.path().display().to_string();
    cfg.profiles.insert("real".into(), profile);
    let args = native_args("#155");
    let mut outcomes = Vec::new();
    for _ in 0..3 {
        outcomes.push(
            super::native_dispatch::record_outcome(
                &cfg,
                "dispatch_ticket",
                Some("#155"),
                &args,
                Err(anyhow::anyhow!(
                    "No registered worker declares profile 'real'"
                )),
            )
            .unwrap()
            .unwrap(),
        );
    }

    assert!(outcomes[0].starts_with("Deferred item "));
    assert!(outcomes[1].starts_with("Deferred item "));
    assert!(outcomes[2].starts_with("Blocked "));
    let entries = crate::ledger::read_entries(&cfg).unwrap();
    assert_eq!(
        crate::ledger::effective_human_gate_from_entries(&entries, "real", "repo", "#155")
            .unwrap()
            .reason_code
            .as_deref(),
        Some("native_handoff_unconfirmed")
    );
    assert_eq!(
        crate::events::read_events(&cfg)
            .unwrap()
            .iter()
            .filter(|event| event.event_type == crate::events::EventType::HumanRequired.as_str())
            .count(),
        1
    );
    assert!(crate::events::read_events(&cfg)
        .unwrap()
        .iter()
        .any(|event| {
            event.details.contains("native_handoff_unconfirmed:")
                && event.event_type == crate::events::EventType::DispatchFinished.as_str()
        }));
}

#[test]
fn confirmed_native_cancellation_is_suppressed_until_bounded_retry() {
    let (tmp, mut cfg) = crate::ledger::test_util::test_config();
    cfg.defaults.artifact_root = tmp.path().display().to_string();
    let mut profile = crate::ledger::test_util::profile();
    profile.artifact_root = tmp.path().display().to_string();
    cfg.profiles.insert("real".into(), profile);
    let args = native_args("#155");
    let outcome = super::native_dispatch::record_outcome(
        &cfg,
        "dispatch_ticket",
        Some("#155"),
        &args,
        Ok(super::native_dispatch::Offered {
            run_id: args.run_id.clone().unwrap(),
            detail: "native run cancelled".into(),
            phase: "cancelled".into(),
        }),
    )
    .unwrap()
    .unwrap();
    assert!(outcome.starts_with("Deferred item "));
    let events = crate::events::read_events(&cfg).unwrap();
    let deferred_at = time::OffsetDateTime::parse(
        &events[0].timestamp,
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap();
    assert!(super::recently_capacity_deferred_work_ids(
        &events,
        &[],
        "real",
        "repo",
        deferred_at + time::Duration::minutes(1),
        None,
    )
    .contains("#155"));
    assert!(super::recently_capacity_deferred_work_ids(
        &events,
        &[],
        "real",
        "repo",
        deferred_at + time::Duration::minutes(6),
        None,
    )
    .is_empty());
}

#[test]
fn capacity_deferral_survives_stuck_action_redispatch() {
    let cfg = controller_config();
    let mut initial = empty_snapshot();
    initial.merge_requests = vec![needs_review_mr("#64"), needs_fix_mr("#155")];
    initial.available_tickets = vec![available_ticket("#200")];
    let events = vec![capacity_event(
        "#155",
        "fix_existing: deferred_capacity: all subscription routes unavailable",
    )];

    let capacity_deferred =
        suppress_recent_capacity_deferrals(&cfg, &mut initial, &events, &[], "real", "real");
    assert_eq!(super::decide_next_action(&initial).work_id(), Some("#64"));

    // A stuck-loop transition rebuilds the snapshot before selecting the next
    // item. The rebuilt view contains #155 again, so both the original action
    // and inherited capacity deferrals must be filtered before re-deciding.
    let mut rebuilt = empty_snapshot();
    rebuilt.merge_requests = vec![needs_review_mr("#64"), needs_fix_mr("#155")];
    rebuilt.available_tickets = vec![available_ticket("#200")];
    let mut inherited_exclusions = capacity_deferred;
    inherited_exclusions.insert("#64".into());
    retain_snapshot_candidates(&mut rebuilt, &inherited_exclusions, &HashSet::new());

    assert_eq!(super::decide_next_action(&rebuilt).work_id(), Some("#200"));
}

#[test]
fn attached_branch_redispatch_skips_work_a_sibling_slot_is_running() {
    // #155's repair branch is attached to a leftover worktree, so the free
    // slot defers it and re-decides from a rebuilt snapshot. #64 is being
    // reviewed in a sibling slot and still appears in that snapshot.
    let rebuilt = || {
        let mut snapshot = empty_snapshot();
        snapshot.merge_requests = vec![needs_review_mr("#64"), needs_fix_mr("#155")];
        snapshot.available_tickets = vec![available_ticket("#200")];
        snapshot
    };
    let deferred = HashSet::from(["#155".to_string()]);

    // Excluding only the deferred repair re-selects the running review: the
    // slot's fill attempt is spent and nothing starts (issue #1369).
    let mut without_claims = rebuilt();
    retain_snapshot_candidates(&mut without_claims, &deferred, &HashSet::new());
    assert_eq!(
        super::decide_next_action(&without_claims).work_id(),
        Some("#64")
    );

    let unavailable = super::intake::unavailable_work_ids(
        &HashSet::new(),
        &["#64".to_string()],
        &HashSet::from(["#64".to_string()]),
    );
    let mut with_claims = rebuilt();
    retain_snapshot_candidates(
        &mut with_claims,
        &unavailable.union(&deferred).cloned().collect(),
        &HashSet::new(),
    );
    assert_eq!(
        super::decide_next_action(&with_claims).work_id(),
        Some("#200")
    );
}

#[test]
fn only_finished_agent_work_can_be_picked_again_in_the_same_batch() {
    let review = super::NextAction::ReviewMr {
        work_id: Some("#64".into()),
        branch: "gah/64".into(),
        mr_url: None,
        reason: "test".into(),
    };
    let merge = super::NextAction::MergeMr {
        work_id: Some("#64".into()),
        branch: "gah/64".into(),
        mr_url: None,
        review_generation: None,
        reason: "test".into(),
    };
    assert!(super::has_follow_up_in_batch(
        &review,
        "Dispatched review for branch 'gah/64'"
    ));
    assert!(!super::has_follow_up_in_batch(
        &review,
        "Error: review preflight failed"
    ));
    assert!(!super::has_follow_up_in_batch(
        &review,
        "Deferred review because configured route capacity is busy; no backend launched"
    ));
    // Another worker or loop holds the item: picking it again loses again.
    assert!(!super::has_follow_up_in_batch(
        &review,
        "Skipped issue #64: held by Kh1ng"
    ));
    // Another worker or loop holds the item: picking it again loses again.
    assert!(!super::has_follow_up_in_batch(
        &review,
        "Skipped issue #64: held by Kh1ng"
    ));
    // A refused merge reports an ordinary outcome; releasing it would retry at once.
    assert!(!super::has_follow_up_in_batch(
        &merge,
        "Merge failed for branch 'gah/64': gh pr merge failed"
    ));
}

#[test]
fn successful_sibling_reopens_refill_after_capacity_deferral() {
    let mut remaining = 0;
    let mut suppressed = false;

    assert!(!update_parallel_refill_budget(
        "Deferred escalate because configured route capacity is busy; no backend launched",
        super::RefillDisposition::SharedDeferred,
        2,
        &mut remaining,
        &mut suppressed,
    ));
    assert!(!suppressed);
    assert_eq!(remaining, 0);

    // A later successful sibling proves the transient condition did not
    // disable discovery for the rest of the batch.
    assert!(!update_parallel_refill_budget(
        "Dispatched review for branch 'gah/example'",
        super::RefillDisposition::Ordinary,
        2,
        &mut remaining,
        &mut suppressed,
    ));
    assert!(!suppressed);
    assert_eq!(remaining, 2);
}

#[test]
fn item_scoped_deferral_keeps_parallel_refill_available() {
    let mut remaining = 0;
    let mut suppressed = false;

    assert!(!update_parallel_refill_budget(
        "Deferred item dispatch_ticket: native handoff unconfirmed",
        super::RefillDisposition::ItemDeferred,
        3,
        &mut remaining,
        &mut suppressed,
    ));

    assert_eq!(remaining, 3);
    assert!(!suppressed);
}

#[test]
fn failed_parallel_result_is_distinct_from_successful_refill() {
    let mut remaining = 0;
    let mut suppressed = false;
    assert!(!update_parallel_refill_budget(
        "Dispatched ticket #1",
        super::RefillDisposition::Ordinary,
        2,
        &mut remaining,
        &mut suppressed,
    ));
    assert_eq!(remaining, 2);

    assert!(update_parallel_refill_budget(
        "Error: repair preflight failed",
        super::RefillDisposition::Ordinary,
        2,
        &mut remaining,
        &mut suppressed,
    ));
    assert!(suppressed);
    assert_eq!(remaining, 0);
}

#[test]
fn operator_shutdown_suppresses_refill_without_becoming_a_worker_failure() {
    let mut remaining = 2;
    let mut suppressed = false;
    assert!(!update_parallel_refill_budget(
        "Error: shutdown requested while codex was running",
        super::RefillDisposition::Ordinary,
        2,
        &mut remaining,
        &mut suppressed,
    ));
    assert!(suppressed);
    assert_eq!(remaining, 0);
}

#[test]
fn route_state_fingerprint_changes_with_effective_configuration() {
    let tmp = tempfile::tempdir().unwrap();
    let _guard =
        crate::test_support::AvailabilityEnvGuard::set(tmp.path().join("availability.json"));
    let mut cfg = controller_config();
    let now = time::OffsetDateTime::now_utc();
    let before = route_state_fingerprint(&cfg, "real", now).unwrap();
    cfg.profiles.get_mut("real").unwrap().routing.default_model = Some("a-different-model".into());
    let after = route_state_fingerprint(&cfg, "real", now).unwrap();
    assert_ne!(before, after);
}

#[test]
fn route_state_fingerprint_changes_when_a_cooldown_expires() {
    let tmp = tempfile::tempdir().unwrap();
    let availability_path = tmp.path().join("availability.json");
    let _guard = crate::test_support::AvailabilityEnvGuard::set(&availability_path);
    let state = crate::availability::AvailabilityState {
        version: crate::availability::CURRENT_VERSION,
        records: vec![crate::availability::AvailabilityRecord {
            backend: "agy".into(),
            backend_instance: None,
            model: Some("Claude Sonnet 4.8 (Thinking)".into()),
            quota_pool: Some("agy-1".into()),
            status: crate::availability::Status::Unavailable,
            reason: crate::availability::Reason::QuotaExhausted,
            observed_at: "2026-07-17T08:00:00Z".into(),
            unavailable_until: Some("2026-07-17T08:10:00Z".into()),
            source: crate::availability::Source::BackendError,
            last_error_summary: None,
        }],
    };
    std::fs::write(&availability_path, serde_json::to_vec(&state).unwrap()).unwrap();
    let parse = |timestamp| {
        time::OffsetDateTime::parse(timestamp, &time::format_description::well_known::Rfc3339)
            .unwrap()
    };
    let cfg = controller_config();
    let blocked = route_state_fingerprint(&cfg, "real", parse("2026-07-17T08:09:00Z")).unwrap();
    let recovered = route_state_fingerprint(&cfg, "real", parse("2026-07-17T08:11:00Z")).unwrap();
    assert_ne!(blocked, recovered);
}

#[test]
fn route_state_fingerprint_is_stable_across_config_reloads_with_hash_maps() {
    let tmp = tempfile::tempdir().unwrap();
    let _guard = crate::test_support::AvailabilityEnvGuard::set(
        tmp.path().join("missing-availability.json"),
    );
    let source = r#"
[profiles.real]
display_name = "Real"
repo_id = "real"
provider = "github"
repo = "owner/real"
local_path = "/tmp/real"
artifact_root = "/tmp/real-artifacts"
default_target_branch = "main"

[profiles.real.max_concurrent_per_model]
"agy/model-a" = 1
"agy-second/model-a" = 1
"codex/model-b" = 2
"opencode/model-c" = 1
"vibe/model-d" = 1

[profiles.real.opencode_idle_timeout_seconds_by_model]
"model-a" = 60
"model-b" = 120
"model-c" = 180
"model-d" = 240
"model-e" = 300
"#;
    let now = time::OffsetDateTime::now_utc();
    let fingerprints = (0..32)
        .map(|_| {
            let cfg: crate::config::GahConfig = toml::from_str(source).unwrap();
            route_state_fingerprint(&cfg, "real", now).unwrap()
        })
        .collect::<std::collections::HashSet<_>>();
    assert_eq!(fingerprints.len(), 1);
}

/// Drives `run_moving_past_held_work` with the real selection: every item in
/// `held` turns out to be held by another worker or loop when it runs.
/// Returns `(work id, action kind)` in the order they ran, and the cycle's
/// final action and outcome.
fn run_cycle(
    snapshot: &crate::status::StatusSnapshot,
    held: &[&str],
) -> (Vec<(String, &'static str)>, super::NextAction, String) {
    let mut ran = Vec::new();
    let (action, outcome) =
        super::run_moving_past_held_work(snapshot, &HashSet::new(), |view, excluded| {
            let action = super::decide_next_action(view);
            assert!(action.work_id().is_none_or(|id| !excluded.contains(id)));
            let outcome = match action.work_id() {
                Some(id) if super::selects_work(&action) => {
                    ran.push((id.to_string(), action.kind()));
                    if held.contains(&id) {
                        format!("Skipped issue {id}: held by Kh1ng")
                    } else {
                        format!("Dispatched {}", action.kind())
                    }
                }
                _ => format!("No action: {}", action.reason()),
            };
            Ok((action, outcome))
        })
        .unwrap();
    (ran, action, outcome)
}

/// A NEEDS_FIX PR whose current review asked for the repair: fix work.
fn repair_mr(work_id: &str) -> crate::sync::SyncMrJson {
    let mut mr = needs_fix_mr(work_id);
    mr.review_generation = Some("generation-1".into());
    mr
}

#[test]
fn a_single_worker_moves_past_held_work_to_the_next_item_in_the_same_cycle() {
    let mut snapshot = empty_snapshot();
    snapshot.merge_requests = vec![needs_review_mr("#10"), repair_mr("#11")];
    snapshot.available_tickets = vec![available_ticket("#12"), available_ticket("#13")];

    let (ran, action, outcome) = run_cycle(&snapshot, &["#10", "#11", "#12"]);

    // Review, fix and implement work all go through the same selection, and
    // the cycle ends on the first item nobody else holds.
    let mut tried = ran.clone();
    tried.sort();
    let expected = [
        ("#10", "review_mr"),
        ("#11", "fix_mr"),
        ("#12", "dispatch_ticket"),
        ("#13", "dispatch_ticket"),
    ]
    .map(|(id, kind)| (id.to_string(), kind));
    assert_eq!(tried, expected);
    assert_eq!(ran.last(), Some(&expected[3]));
    assert_eq!(action.work_id(), Some("#13"));
    assert_eq!(outcome, "Dispatched dispatch_ticket");
}

#[test]
fn moving_past_held_work_never_reaches_work_a_safety_gate_blocks() {
    let mut snapshot = empty_snapshot();
    let mut human_required = available_ticket("#2");
    human_required.human_required = true;
    let mut held_at_intake = available_ticket("#3");
    held_at_intake.has_active_claim = true;
    let mut retry_capped = available_ticket("#4");
    retry_capped.prior_attempt_count = 8;
    retry_capped.genuine_agent_failure_count = 8;
    retry_capped.last_failure_class = Some("agent_failure".into());
    snapshot.available_tickets = vec![
        available_ticket("#1"),
        human_required,
        held_at_intake,
        retry_capped,
    ];
    let mut review_held = needs_fix_mr("#5");
    review_held.classification = "READY_FOR_HUMAN".into();
    review_held.review_verdict = Some("APPROVE".into());
    review_held.ci_passed = true;
    review_held.draft = false;
    snapshot.review_held_work_ids.insert("#5".into());
    let fix_capped = repair_mr("#6");
    snapshot
        .fix_attempt_counts
        .insert(fix_capped.branch.clone(), 2);
    snapshot.merge_requests = vec![review_held, fix_capped];

    let (ran, action, outcome) = run_cycle(&snapshot, &["#1"]);

    // Only the one ungated item ever reaches execution, where its claim is
    // taken; once it is lost nothing else is eligible and the skip stands.
    assert_eq!(ran, [("#1".to_string(), "dispatch_ticket")]);
    assert_eq!(action.work_id(), Some("#1"));
    assert!(outcome.starts_with("Skipped "), "{outcome}");
}
