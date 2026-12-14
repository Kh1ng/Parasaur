//! Central skill-bank binding resolution for backend dispatch (#965).
//!
//! The server owns the bank and project overrides. A central node reads the
//! same JSON file directly; a worker asks the central API and keeps one
//! last-known-good response per profile/backend instance.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use url::Url;

mod binding;
use binding::Binding;

/// Dispatch behavior when neither the central skill bank nor its cache is usable.
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ResolveFailurePolicy {
    #[default]
    FailClosed,
    ProceedWithoutSkills,
}

/// Which surface a resolution serves: the manager chat or a dispatched
/// worker job (issue #1730).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillRole {
    Manager,
    Worker,
}

impl SkillRole {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "manager" => Some(Self::Manager),
            "worker" => Some(Self::Worker),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manager => "manager",
            Self::Worker => "worker",
        }
    }
}

/// Who may receive a skill. `Both` is the default for records written
/// before the audience field existed (#1730).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillAudience {
    Manager,
    Worker,
    #[default]
    Both,
}

impl SkillAudience {
    pub fn allows(self, role: SkillRole) -> bool {
        match self {
            Self::Both => true,
            Self::Manager => role == SkillRole::Manager,
            Self::Worker => role == SkillRole::Worker,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct ResolvedSkill {
    pub id: String,
    pub version: String,
    pub content: String,
    #[serde(default)]
    pub backends: Vec<String>,
    #[serde(default)]
    pub audience: SkillAudience,
}

/// The built-in manager skill is manager-only even in banks, caches and
/// server responses that predate the audience field (#1730).
pub const MANAGER_SKILL_ID: &str = "gah-manager";

pub fn is_manager_only(skill: &ResolvedSkill) -> bool {
    skill.id == MANAGER_SKILL_ID || skill.audience == SkillAudience::Manager
}

/// Drop every skill the role must never receive, after label resolution —
/// whatever label scope the skill is bound at (#1730). A `None` role
/// (status views) applies no filter.
pub fn retain_for_role(skills: &mut Vec<ResolvedSkill>, role: Option<SkillRole>) {
    if let Some(role) = role {
        skills.retain(|skill| {
            if is_manager_only(skill) {
                role == SkillRole::Manager
            } else {
                skill.audience.allows(role)
            }
        });
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct SkillResolution {
    pub profile: String,
    pub backend: String,
    pub instance: Option<String>,
    pub source: String,
    pub skills: Vec<ResolvedSkill>,
    /// When a worker fetched this from central (RFC 3339). Carried by the
    /// last-known-good cache so `gah status` can report its age (#1532).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
}

#[derive(Clone, Deserialize)]
struct SkillBank {
    #[serde(default)]
    skills: Vec<ResolvedSkill>,
    #[serde(default)]
    bindings: HashMap<String, Vec<Binding>>,
    #[serde(rename = "bindingOverrides")]
    binding_overrides: Option<Vec<String>>,
}

fn target_label(backend: &str, instance: Option<&str>) -> String {
    instance
        .map(|instance| format!("instance:{instance}"))
        .unwrap_or_else(|| format!("backend:{backend}"))
}

fn profile_label(profile: &str, target: &str) -> String {
    format!("profile:{profile}:{target}")
}

fn version_cmp(left: &str, right: &str) -> Ordering {
    fn parse(version: &str) -> Option<(Vec<u64>, Option<Vec<String>>)> {
        let without_build = version.split_once('+').map_or(version, |(core, _)| core);
        let (core, prerelease) =
            without_build
                .split_once('-')
                .map_or((without_build, None), |(core, prerelease)| {
                    (
                        core,
                        Some(prerelease.split('.').map(str::to_string).collect()),
                    )
                });
        let numbers = core
            .split('.')
            .map(str::parse::<u64>)
            .collect::<std::result::Result<Vec<_>, _>>()
            .ok()?;
        Some((numbers, prerelease))
    }
    match (parse(left), parse(right)) {
        (Some((mut left_core, left_pre)), Some((mut right_core, right_pre))) => {
            let width = left_core.len().max(right_core.len());
            left_core.resize(width, 0);
            right_core.resize(width, 0);
            let core = left_core.cmp(&right_core);
            if !core.is_eq() {
                return core;
            }
            match (left_pre, right_pre) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(left), Some(right)) => {
                    for (left, right) in left.iter().zip(&right) {
                        let part = match (left.parse::<u64>(), right.parse::<u64>()) {
                            (Ok(left), Ok(right)) => left.cmp(&right),
                            (Ok(_), Err(_)) => Ordering::Less,
                            (Err(_), Ok(_)) => Ordering::Greater,
                            (Err(_), Err(_)) => left.cmp(right),
                        };
                        if !part.is_eq() {
                            return part;
                        }
                    }
                    left.len().cmp(&right.len())
                }
            }
        }
        _ => left.cmp(right),
    }
}

fn resolve_bank(
    bank: SkillBank,
    profile: &str,
    backend: &str,
    instance: Option<&str>,
    role: Option<SkillRole>,
) -> Result<SkillResolution> {
    let binding_overrides = bank.binding_overrides.unwrap_or_else(|| {
        bank.bindings
            .values()
            .flatten()
            .map(|binding| binding.label().to_string())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect()
    });
    let profile_instance =
        instance.map(|value| profile_label(profile, &target_label(backend, Some(value))));
    let profile_backend = profile_label(profile, &target_label(backend, None));
    let canonical_instance = instance.map(|value| target_label(backend, Some(value)));
    let canonical_backend = target_label(backend, None);
    let label = profile_instance
        .iter()
        .chain(std::iter::once(&profile_backend))
        .chain(canonical_instance.iter())
        .chain(std::iter::once(&canonical_backend))
        .find(|label| binding_overrides.contains(label))
        .cloned()
        .unwrap_or(canonical_backend);

    let mut skills = bank
        .bindings
        .iter()
        .filter_map(|(id, bindings)| {
            bindings
                .iter()
                .find(|b| b.label() == label)
                .map(|b| (id, b))
        })
        .map(|(id, binding)| {
            bank.skills
                .iter()
                .filter(|skill| {
                    skill.id == *id && binding.version().is_none_or(|v| skill.version == v)
                })
                .max_by(|left, right| version_cmp(&left.version, &right.version))
                .cloned()
                .with_context(|| {
                    format!(
                        "bound skill '{id}' version {:?} does not exist in the central bank",
                        binding.version()
                    )
                })
        })
        .collect::<Result<Vec<_>>>()?;
    skills.sort_by(|left, right| left.id.cmp(&right.id));
    // Audience filter, applied after label resolution so a role never
    // receives another role's skills whatever label scope they are bound
    // at (#1730).
    retain_for_role(&mut skills, role);
    let resolution = SkillResolution {
        profile: profile.to_string(),
        backend: backend.to_string(),
        instance: instance.map(str::to_string),
        source: if label.starts_with("profile:") {
            "profile"
        } else {
            "canonical"
        }
        .to_string(),
        skills,
        resolved_at: None,
    };
    validate_resolution(&resolution, profile, backend, instance)?;
    Ok(resolution)
}

fn local_bank_path() -> PathBuf {
    std::env::var("PARASAUR_SKILL_BANK_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|_| crate::config::default_config_dir().join("skills.json"))
}

fn cache_path(profile: &str, backend: &str, instance: Option<&str>) -> PathBuf {
    let root = std::env::var("PARASAUR_SKILL_CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| crate::config::default_config_dir().join("skill-cache"));
    let digest = Sha256::digest(format!("{profile}\0{backend}\0{}", instance.unwrap_or("")));
    root.join(format!("{digest:x}.json"))
}

fn write_cache(path: &Path, resolution: &SkillResolution) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating skill cache {}", parent.display()))?;
    }
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&temporary, serde_json::to_vec_pretty(resolution)?)
        .with_context(|| format!("writing skill cache {}", temporary.display()))?;
    std::fs::rename(&temporary, path)
        .with_context(|| format!("installing skill cache {}", path.display()))
}

fn read_cache(path: &Path) -> Result<SkillResolution> {
    let bytes = std::fs::read(path)
        .with_context(|| format!("reading last-known-good skill cache {}", path.display()))?;
    serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing last-known-good skill cache {}", path.display()))
}

fn validate_resolution(
    resolution: &SkillResolution,
    profile: &str,
    backend: &str,
    instance: Option<&str>,
) -> Result<()> {
    if resolution.profile != profile
        || resolution.backend != backend
        || resolution.instance.as_deref() != instance
    {
        anyhow::bail!("central skill resolution does not match the requested target");
    }
    if resolution
        .skills
        .iter()
        .any(|skill| skill.id.trim().is_empty() || skill.version.trim().is_empty())
    {
        anyhow::bail!("resolved skill id/version must not be empty");
    }
    let ids = resolution
        .skills
        .iter()
        .map(|skill| skill.id.as_str())
        .collect::<HashSet<_>>();
    if ids.len() != resolution.skills.len() {
        anyhow::bail!("central skill resolution contains duplicate skill ids");
    }
    if let Some(skill) = resolution.skills.iter().find(|skill| {
        !skill.backends.is_empty() && !skill.backends.iter().any(|value| value == backend)
    }) {
        anyhow::bail!("skill '{}' does not support backend '{backend}'", skill.id);
    }
    Ok(())
}

trait SkillTransport {
    fn get(&self, url: &str, token: Option<&str>) -> Result<Vec<u8>>;
}

struct CurlSkillTransport;

impl SkillTransport for CurlSkillTransport {
    fn get(&self, url: &str, token: Option<&str>) -> Result<Vec<u8>> {
        let response = crate::curl_http::request("GET", url, None, token, 15)?;
        if !(200..300).contains(&response.status) {
            anyhow::bail!(
                "central skill API returned HTTP {}: {}",
                response.status,
                String::from_utf8_lossy(&response.body)
            );
        }
        Ok(response.body)
    }
}

fn resolve_remote(
    transport: &dyn SkillTransport,
    central_url: &str,
    profile: &str,
    backend: &str,
    instance: Option<&str>,
    role: Option<SkillRole>,
    cache: &Path,
) -> Result<SkillResolution> {
    let fetched: Result<SkillResolution> = (|| {
        let mut url = Url::parse(central_url).context("parsing registry_central_url")?;
        url.set_path(&format!(
            "{}/api/skills/resolve",
            url.path().trim_end_matches('/')
        ));
        url.query_pairs_mut()
            .append_pair("profile", profile)
            .append_pair("backend", backend);
        if let Some(instance) = instance {
            url.query_pairs_mut().append_pair("instance", instance);
        }
        if let Some(role) = role {
            url.query_pairs_mut().append_pair("role", role.as_str());
        }
        let token = std::env::var("COORDINATOR_TOKEN").ok();
        let body = transport.get(url.as_str(), token.as_deref())?;
        let mut resolution: SkillResolution =
            serde_json::from_slice(&body).context("parsing central skill resolution")?;
        validate_resolution(&resolution, profile, backend, instance)?;
        // Filter before caching so newly written caches are already clean;
        // pre-upgrade caches are filtered on read below (#1730).
        retain_for_role(&mut resolution.skills, role);
        resolution.resolved_at = crate::clock::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .ok();
        write_cache(cache, &resolution)?;
        Ok(resolution)
    })();
    match fetched {
        Ok(resolution) => Ok(resolution),
        Err(error) => match read_cache(cache) {
            Ok(mut cached) => {
                validate_resolution(&cached, profile, backend, instance)?;
                // A cache written before the upgrade can still hold a
                // manager-only skill; it must never reach a worker (#1730).
                retain_for_role(&mut cached.skills, role);
                eprintln!(
                    "gah: central skill resolution failed ({error:#}); using last-known-good cache {}",
                    cache.display()
                );
                Ok(cached)
            }
            Err(cache_error) => Err(error.context(format!(
                "no usable last-known-good skill cache: {cache_error:#}"
            ))),
        },
    }
}

/// Role every dispatched worker job resolves under: worker jobs never receive
/// manager-only skills such as the seeded `gah-manager` skill (#1730).
pub const DISPATCH_SKILL_ROLE: SkillRole = SkillRole::Worker;

pub fn resolve(
    defaults: &crate::config::Defaults,
    profile: &str,
    backend: &str,
    instance: Option<&str>,
    role: Option<SkillRole>,
) -> Result<SkillResolution> {
    if let Some(central_url) = defaults.registry_central_url.as_deref() {
        return resolve_remote(
            &CurlSkillTransport,
            central_url,
            profile,
            backend,
            instance,
            role,
            &cache_path(profile, backend, instance),
        );
    }
    resolve_local(profile, backend, instance, role)
}

/// Resolve dispatch skills, recording outages and the launch decision per attempt.
/// Runners without native skill support always proceed after a resolution failure.
pub(crate) fn resolve_for_dispatch(
    defaults: &crate::config::Defaults,
    profile: &str,
    identity: &crate::execution_identity::ExecutionIdentity,
    runner_kind: crate::backend_kind::BackendKind,
    policy: ResolveFailurePolicy,
    session_dir: &Path,
) -> Result<Vec<ResolvedSkill>> {
    match resolve(
        defaults,
        profile,
        &identity.logical_backend,
        identity
            .explicit_instance
            .then_some(identity.backend_instance.as_str()),
        // Every dispatched job -- improve, fix, experiment, pm, review,
        // research, audit, estimate -- resolves as a worker, so manager-only
        // skills never reach the job prompt whatever label they are bound at
        // (#1730).
        Some(DISPATCH_SKILL_ROLE),
    ) {
        Ok(resolution) => Ok(resolution.skills),
        Err(error) => {
            // Keep this match exhaustive per src/backend_kind.rs's exhaustiveness rule.
            let supports_skills = match runner_kind {
                crate::backend_kind::BackendKind::Claude => false,
                crate::backend_kind::BackendKind::Codex => false,
                crate::backend_kind::BackendKind::Opencode => false,
                crate::backend_kind::BackendKind::Openhands => true,
                crate::backend_kind::BackendKind::Vibe => false,
                crate::backend_kind::BackendKind::Agy => false,
                crate::backend_kind::BackendKind::Hermes => true,
            };
            let fail_closed = supports_skills && policy == ResolveFailurePolicy::FailClosed;
            let action = if fail_closed {
                "fail_closed"
            } else {
                "proceed_without_skills"
            };
            let error_text = crate::redact::redact(&format!("{error:#}"));
            eprintln!(
                "gah: skill resolution failed for {} ({action}): {error_text}",
                identity.logical_backend
            );
            let record = serde_json::json!({
                "backend": identity.logical_backend,
                "backend_instance": identity.backend_instance,
                "runner_kind": runner_kind.as_str(),
                "supports_skills": supports_skills,
                "policy": policy,
                "action": action,
                "error": error_text,
            });
            if let Err(record_error) = std::fs::write(
                session_dir.join("skill-resolution-failure.json"),
                serde_json::to_vec_pretty(&record).expect("JSON values always serialize"),
            ) {
                eprintln!("gah: could not record skill resolution failure: {record_error}");
            }
            if fail_closed {
                return Err(error.context("skill resolution failed (policy: fail_closed)"));
            }
            Ok(Vec::new())
        }
    }
}

fn resolve_local(
    profile: &str,
    backend: &str,
    instance: Option<&str>,
    role: Option<SkillRole>,
) -> Result<SkillResolution> {
    let path = local_bank_path();
    if !path.exists() {
        return Ok(SkillResolution {
            profile: profile.to_string(),
            backend: backend.to_string(),
            instance: instance.map(str::to_string),
            source: "canonical".to_string(),
            skills: vec![],
            resolved_at: None,
        });
    }
    let bytes = std::fs::read(&path)
        .with_context(|| format!("reading central skill bank {}", path.display()))?;
    let bank = serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing central skill bank {}", path.display()))?;
    resolve_bank(bank, profile, backend, instance, role)
}

/// Same resolution as `resolve`, but never performs network I/O: when a
/// central registry is configured this reads only the last-known-good local
/// cache (or reports failure if there isn't one yet), rather than issuing a
/// bounded-but-still-blocking HTTP GET. For read-only, frequently-polled call
/// sites (`gah status`, `gah skills status`) that must stay non-blocking
/// (#966 AC6) -- an actual dispatch still goes through `resolve`, which is
/// allowed to hit the network because it already bounds itself to one
/// backend invocation, not a hot status path.
pub fn resolve_cached_only(
    defaults: &crate::config::Defaults,
    profile: &str,
    backend: &str,
    instance: Option<&str>,
) -> Result<SkillResolution> {
    // Status paths resolve under the dispatch role so they report what a
    // worker job would actually receive (#1730).
    let role = Some(DISPATCH_SKILL_ROLE);
    if defaults.registry_central_url.is_some() {
        let cache = cache_path(profile, backend, instance);
        let mut cached = read_cache(&cache)?;
        validate_resolution(&cached, profile, backend, instance)?;
        retain_for_role(&mut cached.skills, role);
        return Ok(cached);
    }
    resolve_local(profile, backend, instance, role)
}

pub fn materialize_args(
    backend: &str,
    configured_args: &[String],
    skills: &[ResolvedSkill],
) -> Vec<String> {
    let mut args =
        crate::runner::resolve::filtered_configured_backend_args(backend, configured_args);
    if matches!(backend, "hermes" | "openhands") && !skills.is_empty() {
        args.push("--skills".into());
        args.extend(skills.iter().map(|skill| skill.id.clone()));
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill(id: &str, version: &str) -> ResolvedSkill {
        ResolvedSkill {
            id: id.into(),
            version: version.into(),
            content: format!("{id} instructions"),
            backends: vec!["hermes".into()],
            audience: SkillAudience::Both,
        }
    }

    #[test]
    fn profile_override_replaces_canonical_and_resolves_newest_version() {
        let bank = SkillBank {
            skills: vec![
                skill("alpha", "1.0.0"),
                skill("alpha", "2.0.0"),
                skill("beta", "1.0.0"),
            ],
            bindings: HashMap::from([
                ("alpha".into(), vec!["backend:hermes".into()]),
                ("beta".into(), vec!["profile:repo:backend:hermes".into()]),
            ]),
            binding_overrides: Some(vec![
                "backend:hermes".into(),
                "profile:repo:backend:hermes".into(),
            ]),
        };

        let resolved = resolve_bank(bank, "repo", "hermes", None, None).unwrap();

        assert_eq!(resolved.source, "profile");
        assert_eq!(
            resolved
                .skills
                .iter()
                .map(|skill| skill.id.as_str())
                .collect::<Vec<_>>(),
            ["beta"]
        );
    }

    #[test]
    fn missing_bound_skill_fails_before_dispatch() {
        let bank = SkillBank {
            skills: vec![],
            bindings: HashMap::from([("missing".into(), vec!["backend:hermes".into()])]),
            binding_overrides: Some(vec!["backend:hermes".into()]),
        };

        assert!(resolve_bank(bank, "repo", "hermes", None, None)
            .unwrap_err()
            .to_string()
            .contains("does not exist"));
    }

    #[test]
    fn native_skill_args_replace_deprecated_profile_flags() {
        let args = materialize_args(
            "hermes",
            &["--skills=legacy".into(), "--trace".into()],
            &[skill("alpha", "2.0.0")],
        );
        assert_eq!(args, ["--trace", "--skills", "alpha"]);
        assert_eq!(
            materialize_args("codex", &["--trace".into()], &[skill("alpha", "2.0.0")]),
            ["--trace"]
        );
    }

    struct Offline;

    impl SkillTransport for Offline {
        fn get(&self, _url: &str, _token: Option<&str>) -> Result<Vec<u8>> {
            anyhow::bail!("offline")
        }
    }

    #[test]
    fn remote_outage_uses_last_known_good_cache() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("skills.json");
        let expected = SkillResolution {
            profile: "repo".into(),
            backend: "hermes".into(),
            instance: None,
            source: "canonical".into(),
            skills: vec![skill("alpha", "1.0.0")],
            resolved_at: None,
        };
        write_cache(&cache, &expected).unwrap();

        let actual = resolve_remote(
            &Offline,
            "http://central:3773",
            "repo",
            "hermes",
            None,
            None,
            &cache,
        )
        .unwrap();

        assert_eq!(actual, expected);
    }

    // #1730: the audience lives on the skill record, not on the binding
    // label, so a manager-only skill is filtered for workers at every label
    // scope.
    fn manager_seeded_bank() -> SkillBank {
        SkillBank {
            skills: vec![ResolvedSkill {
                id: "gah-manager".into(),
                version: "1.0.0".into(),
                content: "# Role: Parasaur Manager".into(),
                backends: vec!["hermes".into()],
                audience: SkillAudience::Manager,
            }],
            bindings: HashMap::from([(
                "gah-manager".into(),
                // Legacy layout: bound at an unscoped label, including a
                // profile override the chat UI can write.
                vec![
                    "backend:hermes".into(),
                    "profile:repo:backend:hermes".into(),
                ],
            )]),
            binding_overrides: Some(vec![
                "backend:hermes".into(),
                "profile:repo:backend:hermes".into(),
            ]),
        }
    }

    #[test]
    fn manager_only_skill_is_filtered_for_workers_at_every_label_scope() {
        // The post-#1730 seed: gah-manager is manager-only on the record and
        // bound at unscoped labels (canonical and profile override).
        let worker = resolve_bank(
            manager_seeded_bank(),
            "repo",
            "hermes",
            None,
            Some(SkillRole::Worker),
        )
        .unwrap();
        assert!(
            worker.skills.is_empty(),
            "a worker dispatch must not resolve the manager skill: {:?}",
            worker.skills
        );
        let manager = resolve_bank(
            manager_seeded_bank(),
            "repo",
            "hermes",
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
            ["gah-manager"]
        );
        // A role-less resolution (status views) applies no audience filter.
        let unscoped = resolve_bank(manager_seeded_bank(), "repo", "hermes", None, None).unwrap();
        assert_eq!(unscoped.skills.len(), 1);
    }

    #[test]
    fn builtin_manager_skill_id_is_manager_only_even_without_the_audience_field() {
        // Banks written before the audience field existed (and old server
        // responses) carry no audience; the built-in id is still manager-only.
        let mut bank = manager_seeded_bank();
        bank.skills[0].audience = SkillAudience::Both;
        let worker = resolve_bank(
            bank.clone(),
            "repo",
            "hermes",
            None,
            Some(SkillRole::Worker),
        )
        .unwrap();
        assert!(worker.skills.is_empty());
        let manager = resolve_bank(bank, "repo", "hermes", None, Some(SkillRole::Manager)).unwrap();
        assert_eq!(manager.skills.len(), 1);
    }

    #[test]
    fn pre_upgrade_cache_is_filtered_on_read_during_an_outage() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("skills.json");
        // Literal pre-upgrade cache JSON: the manager skill is present and
        // the record has no audience field at all, exactly as an old binary
        // wrote it. Written as raw JSON so this test fails if the field ever
        // becomes required for deserialization.
        std::fs::write(
            &cache,
            r##"{"profile":"repo","backend":"hermes","instance":null,"source":"canonical","resolved_at":null,"skills":[{"id":"gah-manager","version":"1.0.0","content":"# Role: Parasaur Manager","backends":["hermes"]}]}"##,
        )
        .unwrap();

        let actual = resolve_remote(
            &Offline,
            "http://central:3773",
            "repo",
            "hermes",
            None,
            Some(SkillRole::Worker),
            &cache,
        )
        .unwrap();
        assert!(
            actual.skills.is_empty(),
            "a legacy cache must not hand the manager skill to a worker: {:?}",
            actual.skills
        );

        let manager = resolve_remote(
            &Offline,
            "http://central:3773",
            "repo",
            "hermes",
            None,
            Some(SkillRole::Manager),
            &cache,
        )
        .unwrap();
        assert_eq!(manager.skills.len(), 1);
    }

    /// One shared fixture pins the TypeScript and Rust resolvers together:
    /// tests/fixtures/skill_bank_audience.json holds a bank plus the expected
    /// skill ids per (profile, backend, instance, role).
    #[test]
    fn shared_fixture_pins_both_resolvers() {
        #[derive(Deserialize)]
        struct Fixture {
            bank: SkillBank,
            cases: Vec<FixtureCase>,
        }
        #[derive(Deserialize)]
        struct FixtureCase {
            profile: String,
            backend: String,
            instance: Option<String>,
            role: Option<String>,
            expected: Vec<String>,
        }
        let fixture: Fixture =
            serde_json::from_str(include_str!("../tests/fixtures/skill_bank_audience.json"))
                .unwrap();
        for case in &fixture.cases {
            let role = case.role.as_deref().and_then(SkillRole::parse);
            let resolved = resolve_bank(
                fixture.bank.clone(),
                &case.profile,
                &case.backend,
                case.instance.as_deref(),
                role,
            )
            .unwrap();
            let actual: Vec<String> = resolved
                .skills
                .iter()
                .map(|skill| format!("{}@{}", skill.id, skill.version))
                .collect();
            assert_eq!(
                actual, case.expected,
                "case profile={} backend={} instance={:?} role={:?}",
                case.profile, case.backend, case.instance, case.role
            );
        }
    }
}
