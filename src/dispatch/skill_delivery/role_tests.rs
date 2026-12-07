//! #1730 regression: a dispatched worker job's assembled prompt must not
//! carry the manager's role text, while the manager chat keeps its own.

use crate::backend_kind::BackendKind;
use crate::execution_identity::ExecutionIdentity;
use crate::runner::backend_runner::for_kind;
use crate::skill_bindings::{ResolveFailurePolicy, ResolvedSkill, SkillAudience, SkillRole};

struct BankEnv(Option<std::ffi::OsString>);
impl Drop for BankEnv {
    fn drop(&mut self) {
        match self.0.take() {
            Some(value) => std::env::set_var("PARASAUR_SKILL_BANK_PATH", value),
            None => std::env::remove_var("PARASAUR_SKILL_BANK_PATH"),
        }
    }
}

/// A bank as it exists on real installs today: the manager skill is bound to
/// the unscoped canonical label AND to a profile override (the chat UI saves
/// the inherited selection plus a toggle there), and its record predates the
/// audience field.
fn write_legacy_bank(path: &std::path::Path) {
    std::fs::write(
        path,
        serde_json::json!({
            "skills": [
                {
                    "id": "gah-manager",
                    "version": "1.0.0",
                    "content": "# Role: Parasaur Manager\n\nYou do not write the fix yourself. One worker writes it, from your job file, in one bounded run.",
                    "backends": ["codex"]
                },
                {
                    "id": "team-rules",
                    "version": "1.0.0",
                    "content": "Follow the team rules.",
                    "backends": ["codex"]
                }
            ],
            "bindings": {
                "gah-manager": ["backend:codex", "profile:test:backend:codex"],
                "team-rules": ["profile:test:backend:codex"]
            },
            "bindingOverrides": ["backend:codex", "profile:test:backend:codex"]
        })
        .to_string(),
    )
    .unwrap();
}

#[test]
fn worker_job_prompt_carries_the_worker_role_text_not_the_managers() {
    let _exec = crate::test_support::ExecGuard::new();
    let tmp = tempfile::tempdir().unwrap();
    let bank = tmp.path().join("skills.json");
    let _bank_env = BankEnv(std::env::var_os("PARASAUR_SKILL_BANK_PATH"));
    std::env::set_var("PARASAUR_SKILL_BANK_PATH", &bank);
    write_legacy_bank(&bank);

    crate::dispatch::test_util::init_repo(tmp.path());
    let profile = crate::dispatch::test_util::profile(tmp.path());
    let cfg = crate::dispatch::test_util::gah_config_with_ledger(tmp.path(), Default::default());
    let identity = ExecutionIdentity::legacy_candidate("codex", None::<String>, None::<String>);
    let session = tmp.path().join("attempt-1");
    std::fs::create_dir(&session).unwrap();

    // Every dispatched job kind (improve, fix, experiment, pm, review,
    // research, audit, estimate) resolves its skills through here, under the
    // worker role.
    let skills = crate::skill_bindings::resolve_for_dispatch(
        &cfg.defaults,
        "test",
        &identity,
        BackendKind::Codex,
        ResolveFailurePolicy::FailClosed,
        &session,
    )
    .unwrap();
    assert_eq!(
        skills.iter().map(|skill| skill.id.as_str()).collect::<Vec<_>>(),
        ["team-rules"],
        "the profile override still binds gah-manager, but the worker role must filter it: {skills:?}"
    );
    let task = crate::dispatch::prompts::build_task(&profile, tmp.path(), "fix", "#1730", None);
    let worker_prompt = super::prompt(for_kind(BackendKind::Codex).as_ref(), &task, &skills);
    assert!(
        !worker_prompt.contains("Parasaur Manager"),
        "worker prompt leaked the manager role text: {worker_prompt}"
    );
    assert!(
        !worker_prompt.contains("You do not write the fix yourself"),
        "worker prompt leaked the manager role text: {worker_prompt}"
    );
    assert!(
        worker_prompt.contains("Fix the specific issue described in the Focus section below"),
        "worker prompt lost the worker's own instruction: {worker_prompt}"
    );

    // The manager chat keeps its own role text: a manager-role resolution
    // still returns the manager skill (the server applies it via
    // applyBoundSkills; this Rust prompt() is the worker-only boundary).
    let manager = crate::skill_bindings::resolve(
        &cfg.defaults,
        "test",
        "codex",
        None,
        Some(SkillRole::Manager),
    )
    .unwrap();
    assert_eq!(
        manager
            .skills
            .iter()
            .map(|skill| skill.id.as_str())
            .collect::<Vec<_>>(),
        ["gah-manager", "team-rules"]
    );
    assert!(
        manager.skills[0]
            .content
            .contains("# Role: Parasaur Manager"),
        "manager resolution lost the manager role text: {:?}",
        manager.skills[0].content
    );
}

#[test]
fn delivery_boundary_refuses_a_manager_only_skill_handed_over_directly() {
    // An old server response or a pre-upgrade cache can still contain the
    // manager skill; the worker delivery path must drop it even then.
    let runner = for_kind(BackendKind::Codex);
    let manager_skill = ResolvedSkill {
        id: "gah-manager".into(),
        version: "1.0.0".into(),
        content: "# Role: Parasaur Manager\n\nYou do not write the fix yourself.".into(),
        backends: vec!["codex".into()],
        audience: SkillAudience::Both, // old server: no audience field sent
    };
    let worker_skill = ResolvedSkill {
        id: "team-rules".into(),
        version: "1.0.0".into(),
        content: "Follow the team rules.".into(),
        backends: vec!["codex".into()],
        audience: SkillAudience::Both,
    };
    let task = "Fix the specific issue described in the Focus section below.";
    let prompt = super::prompt(
        runner.as_ref(),
        task,
        &[manager_skill.clone(), worker_skill],
    );
    assert!(!prompt.contains("Parasaur Manager"), "{prompt}");
    assert!(
        !prompt.contains("You do not write the fix yourself"),
        "{prompt}"
    );
    assert!(prompt.contains("## team-rules@1.0.0"), "{prompt}");
    assert!(
        prompt.contains("# Current request\nFix the specific issue"),
        "{prompt}"
    );

    // A manager-only skill marked via the audience field is dropped too.
    let mut marked = manager_skill;
    marked.id = "custom-manager".into();
    marked.audience = SkillAudience::Manager;
    let prompt = super::prompt(runner.as_ref(), task, &[marked]);
    assert_eq!(
        prompt, task,
        "only manager-only skills handed over: {prompt}"
    );
}
