use anyhow::Result;

pub(super) fn record_terminal_refusal(
    cfg: &crate::config::GahConfig,
    args: &crate::dispatch::DispatchArgs,
    label: &str,
    work_id: Option<&str>,
    route: &crate::routing::RouteError,
) -> Result<Option<String>> {
    let profile = crate::config::get_profile(cfg, &args.profile)?;
    let Some(work_id) = work_id else {
        return defer_unconfirmed(cfg, args, label, None, &anyhow::Error::new(route.clone()));
    };
    if !route.is_item_scoped() {
        return defer_route_refusal(cfg, args, label, Some(work_id), route);
    }
    let mut entry = crate::ledger::LedgerEntry::new(
        &args.profile,
        profile,
        &args.backend,
        &args.mode,
        &args.target,
        args.run_id.clone(),
        None,
    );
    entry.work_id = Some(work_id.to_string());
    entry.dispatch_reason = args.dispatch_reason.clone();
    entry.requested_model = args.model.clone();
    entry.branch = args.existing_branch.clone().or_else(|| args.branch.clone());
    entry.human_required = true;
    entry.record_route_refusal(route);
    let reason_code = match route {
        crate::routing::RouteError::ApprovalRequired { .. } => {
            crate::controller::HumanRequiredReason::PolicyApproval
        }
        crate::routing::RouteError::NoEligibleBackend { .. } => {
            crate::controller::HumanRequiredReason::NativeRouteUnavailable
        }
    };
    entry.human_required_reason_code = Some(reason_code.as_str().to_string());
    if matches!(route, crate::routing::RouteError::NoEligibleBackend { .. }) {
        entry.error_summary = Some(route.to_string());
    }
    entry.set_failure(
        crate::ledger::FailureClass::HumanBlocked,
        crate::ledger::FailureStage::Route,
    );
    if args.expected_review_generation.is_some()
        && (args.mode == "review" || args.dispatch_reason.as_deref() == Some("post_review_repair"))
    {
        entry.review_contract_version = Some(crate::ledger::REVIEW_CONTRACT_VERSION);
        entry.review_generation = args.expected_review_generation.clone();
    }

    let appended = crate::ledger::append_human_gate_if_transition(cfg, &entry)?;
    let error = anyhow::Error::new(route.clone());
    let message = entry
        .error_summary
        .clone()
        .unwrap_or_else(|| route.to_string());
    if appended {
        crate::events::record_dispatch_error(
            cfg,
            crate::events::EventType::HumanRequired,
            Some(&args.profile),
            Some(work_id),
            args.run_id.as_deref(),
            format!("Blocked {label}: {message}"),
            Some(reason_code.as_str()),
            &error,
        )?;
    }
    if appended {
        crate::notifications::notify_terminal_failure(
            cfg,
            profile,
            crate::notifications::TerminalFailurePayload {
                profile: &entry.profile,
                work_id,
                run_id: args.run_id.as_deref().unwrap_or("unknown"),
                failure_class: entry.failure_class.as_deref().unwrap_or("backend_error"),
                failure_stage: entry.failure_stage.as_deref(),
                attempt_count: entry.attempts_started,
                error_summary: entry.error_summary.as_deref(),
                mr_url: entry.mr_url.as_deref().or(entry.branch.as_deref()),
            },
        );
    }
    Ok(Some(format!("Blocked {label}: {message}")))
}

pub(super) fn defer_route_refusal(
    cfg: &crate::config::GahConfig,
    args: &crate::dispatch::DispatchArgs,
    label: &str,
    work_id: Option<&str>,
    route: &crate::routing::RouteError,
) -> Result<Option<String>> {
    let route_state = super::route_state_fingerprint(cfg, &args.profile, crate::clock::now_utc())
        .ok()
        .map(|fingerprint| format!(" route_state={fingerprint}"))
        .unwrap_or_default();
    crate::events::record_dispatch_error(
        cfg,
        crate::events::EventType::DispatchFinished,
        Some(&args.profile),
        work_id,
        args.run_id.as_deref(),
        format!("{label}: native_route_unavailable: {route}{route_state}"),
        Some("native_handoff_retry"),
        &anyhow::Error::new(route.clone()),
    )?;
    Ok(Some(format!(
        "Deferred item {label}: native route is temporarily unavailable: {route}; retry uses bounded backoff"
    )))
}

pub(super) fn defer_unconfirmed(
    cfg: &crate::config::GahConfig,
    args: &crate::dispatch::DispatchArgs,
    label: &str,
    work_id: Option<&str>,
    error: &anyhow::Error,
) -> Result<Option<String>> {
    let events = crate::events::read_events(cfg)?;
    let consecutive = consecutive_unconfirmed(&events, &args.profile, work_id);
    if consecutive + 1 >= MAX_UNCONFIRMED_HANDOFFS {
        return record_unconfirmed_gate(cfg, args, label, work_id, error, consecutive + 1);
    }
    let route_state = super::route_state_fingerprint(cfg, &args.profile, crate::clock::now_utc())
        .ok()
        .map(|fingerprint| format!(" route_state={fingerprint}"))
        .unwrap_or_default();
    crate::events::record_dispatch_error(
        cfg,
        crate::events::EventType::DispatchFinished,
        Some(&args.profile),
        work_id,
        args.run_id.as_deref(),
        format!("{label}: native_handoff_unconfirmed: {error:#}{route_state}"),
        Some("native_handoff_retry"),
        error,
    )?;
    Ok(Some(format!(
        "Deferred item {label}: native handoff unconfirmed: {error:#}; retry uses bounded backoff"
    )))
}

const MAX_UNCONFIRMED_HANDOFFS: usize = 3;

fn consecutive_unconfirmed(
    events: &[crate::events::ControllerEvent],
    profile: &str,
    work_id: Option<&str>,
) -> usize {
    let Some(work_id) = work_id else {
        return 0;
    };
    let work_id = crate::work_claim::normalize_work_identity(work_id);
    let mut count = 0;
    for event in events.iter().rev().filter(|event| {
        event.profile.as_deref() == Some(profile)
            && event.event_type == crate::events::EventType::DispatchFinished.as_str()
            && event
                .work_id
                .as_deref()
                .is_some_and(|id| crate::work_claim::normalize_work_identity(id) == work_id)
    }) {
        if event.reason_code.as_deref() == Some("native_handoff_retry")
            && event.details.contains("native_handoff_unconfirmed:")
        {
            count += 1;
        } else {
            break;
        }
    }
    count
}

fn record_unconfirmed_gate(
    cfg: &crate::config::GahConfig,
    args: &crate::dispatch::DispatchArgs,
    label: &str,
    work_id: Option<&str>,
    error: &anyhow::Error,
    attempts: usize,
) -> Result<Option<String>> {
    let Some(work_id) = work_id else {
        return Ok(Some(format!(
            "Deferred item {label}: native handoff unconfirmed: {error:#}; retry uses bounded backoff"
        )));
    };
    let profile = crate::config::get_profile(cfg, &args.profile)?;
    let mut entry = crate::ledger::LedgerEntry::new(
        &args.profile,
        profile,
        &args.backend,
        &args.mode,
        &args.target,
        args.run_id.clone(),
        None,
    );
    entry.work_id = Some(work_id.to_string());
    entry.dispatch_reason = args.dispatch_reason.clone();
    entry.human_required = true;
    entry.human_required_reason_code = Some(
        crate::controller::HumanRequiredReason::NativeHandoffUnconfirmed
            .as_str()
            .to_string(),
    );
    entry.error_summary = Some(format!(
        "native handoff remained unconfirmed after {attempts} attempts: {error:#}"
    ));
    entry.set_failure(
        crate::ledger::FailureClass::HarnessError,
        crate::ledger::FailureStage::Route,
    );
    if args.expected_review_generation.is_some()
        && (args.mode == "review" || args.dispatch_reason.as_deref() == Some("post_review_repair"))
    {
        entry.review_contract_version = Some(crate::ledger::REVIEW_CONTRACT_VERSION);
        entry.review_generation = args.expected_review_generation.clone();
    }
    let appended = crate::ledger::append_human_gate_if_transition(cfg, &entry)?;
    if appended {
        crate::events::record_dispatch_error(
            cfg,
            crate::events::EventType::HumanRequired,
            Some(&args.profile),
            Some(work_id),
            args.run_id.as_deref(),
            entry.error_summary.clone().unwrap_or_default(),
            Some(crate::controller::HumanRequiredReason::NativeHandoffUnconfirmed.as_str()),
            error,
        )?;
        crate::notifications::notify_terminal_failure(
            cfg,
            profile,
            crate::notifications::TerminalFailurePayload {
                profile: &entry.profile,
                work_id,
                run_id: args.run_id.as_deref().unwrap_or("unknown"),
                failure_class: entry.failure_class.as_deref().unwrap_or("harness_error"),
                failure_stage: entry.failure_stage.as_deref(),
                attempt_count: entry.attempts_started,
                error_summary: entry.error_summary.as_deref(),
                mr_url: entry.mr_url.as_deref().or(entry.branch.as_deref()),
            },
        );
    }
    Ok(Some(format!(
        "Blocked {label}: native handoff remained unconfirmed after {attempts} attempts; {error:#}"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn review_fixture() -> (
        tempfile::TempDir,
        crate::config::GahConfig,
        crate::dispatch::DispatchArgs,
        crate::routing::RouteError,
    ) {
        let (tmp, mut cfg) = crate::ledger::test_util::test_config();
        let mut profile = crate::ledger::test_util::profile();
        profile.artifact_root = tmp.path().display().to_string();
        cfg.profiles.insert("real".into(), profile);
        let args = serde_json::from_value(serde_json::json!({
            "profile":"real","mode":"review","backend":"auto","target":"gah/155",
            "current_branch":false,"dry_run":false,"retries":2,"allow_draft_fail":false,
            "prod":false,"issue_intake_override":false,"allow_unknown_red_baseline":false,
            "escalate":false,"skip_validation_gate":false,"dispatch_reason":"review",
            "work_id":"#155","run_id":uuid::Uuid::new_v4().to_string(),
            "expected_review_generation":"generation-1"
        }))
        .unwrap();
        let route = crate::routing::RouteError::NoEligibleBackend {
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
        (tmp, cfg, args, route)
    }

    #[test]
    fn review_refusal_gate_survives_reload_and_is_appended_once() {
        let (_tmp, cfg, args, route) = review_fixture();
        for _ in 0..3 {
            record_terminal_refusal(&cfg, &args, "review", Some("#155"), &route).unwrap();
        }

        let entries = crate::ledger::read_entries(&cfg).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0].review_contract_version,
            Some(crate::ledger::REVIEW_CONTRACT_VERSION)
        );
        assert_eq!(
            entries[0].review_generation.as_deref(),
            Some("generation-1")
        );
        assert!(
            crate::ledger::effective_human_gate_from_entries(&entries, "real", "repo", "#155")
                .is_some()
        );
        assert_eq!(
            crate::events::read_events(&cfg)
                .unwrap()
                .iter()
                .filter(|event| event.event_type == crate::events::EventType::HumanRequired.as_str())
                .count(),
            1
        );
    }

    #[test]
    fn fleet_route_refusal_and_missing_work_id_remain_retryable() {
        let (_tmp, cfg, args, _) = review_fixture();
        let fleet_refusal = crate::routing::RouteError::NoEligibleBackend {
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
        let outcome = record_terminal_refusal(&cfg, &args, "review", Some("#155"), &fleet_refusal)
            .unwrap()
            .unwrap();
        assert!(outcome.starts_with("Deferred item "));
        assert!(crate::ledger::effective_human_gate_from_entries(
            &crate::ledger::read_entries(&cfg).unwrap(),
            "real",
            "repo",
            "#155"
        )
        .is_none());

        let item_refusal = crate::routing::RouteError::NoEligibleBackend {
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
        let outcome = record_terminal_refusal(&cfg, &args, "manual", None, &item_refusal)
            .unwrap()
            .unwrap();
        assert!(outcome.starts_with("Deferred item "));
        assert!(!outcome.starts_with("Error:"));
    }
}
