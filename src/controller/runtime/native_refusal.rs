use anyhow::{Context, Result};

pub(super) fn record_terminal_refusal(
    cfg: &crate::config::GahConfig,
    args: &crate::dispatch::DispatchArgs,
    label: &str,
    work_id: Option<&str>,
    route: &crate::routing::RouteError,
) -> Result<Option<String>> {
    let profile = crate::config::get_profile(cfg, &args.profile)?;
    let work_id = work_id.context("Native route refusal requires work identity")?;
    let (selected_backend, selected_model, skipped, reason_code, failure_class, message) =
        match route {
            crate::routing::RouteError::NoEligibleBackend {
                preferred_backend,
                preferred_model,
                skipped,
                ..
            } => (
                preferred_backend.clone(),
                preferred_model.clone(),
                skipped,
                crate::controller::HumanRequiredReason::NativeRouteUnavailable,
                crate::ledger::FailureClass::BackendError,
                route.to_string(),
            ),
            crate::routing::RouteError::ApprovalRequired {
                backend,
                backend_instance,
                model,
                skipped,
            } => (
                backend.clone(),
                model.clone(),
                skipped,
                crate::controller::HumanRequiredReason::PolicyApproval,
                crate::ledger::FailureClass::HumanBlocked,
                format!(
                    "paid route approval required; run: gah route-approval grant --profile {} {} --backend {}{}{}",
                    args.profile,
                    work_id,
                    backend,
                    backend_instance
                        .as_deref()
                        .filter(|instance| *instance != backend)
                        .map(|instance| format!(" --instance {instance}"))
                        .unwrap_or_default(),
                    model
                        .as_deref()
                        .map(|model| format!(" --model {model}"))
                        .unwrap_or_default()
                ),
            ),
        };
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
    entry.human_required_reason_code = Some(reason_code.as_str().to_string());
    entry.error_summary = Some(message.clone());
    entry.set_failure(failure_class, crate::ledger::FailureStage::Route);
    entry.routing_diagnostics = Some(crate::ledger::RoutingDiagnostics {
        selected_backend: Some(selected_backend),
        selected_model,
        candidates: skipped
            .iter()
            .enumerate()
            .map(
                |(index, candidate)| crate::ledger::RoutingCandidateDiagnostic {
                    backend: candidate.backend.clone(),
                    backend_instance: candidate.backend_instance.clone(),
                    model: candidate.model.clone(),
                    consideration_order: Some(index),
                    skip_reason: Some(candidate.reason.clone()),
                    unavailable_until: candidate.unavailable_until.clone(),
                    ..Default::default()
                },
            )
            .collect(),
        human_summary: Some(route.to_string()),
        ..Default::default()
    });

    let appended = crate::ledger::append_human_gate_if_transition(cfg, &entry)?;
    let error = anyhow::Error::new(route.clone());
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

pub(super) fn defer_unconfirmed(
    cfg: &crate::config::GahConfig,
    args: &crate::dispatch::DispatchArgs,
    label: &str,
    work_id: Option<&str>,
    error: &anyhow::Error,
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
        format!("{label}: deferred_capacity: native handoff unconfirmed: {error:#}{route_state}"),
        Some("native_handoff"),
        error,
    )?;
    Ok(Some(format!(
        "Deferred {label}: native handoff unconfirmed: {error:#}; retry uses bounded backoff"
    )))
}
