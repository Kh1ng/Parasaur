use regex::Regex;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

mod support;

const DEFAULT_MAX_LINES: usize = 1500;

#[derive(Debug, Deserialize)]
struct RustSourceBaseline {
    #[serde(default = "default_max_lines")]
    threshold: usize,
    #[serde(default)]
    files: BTreeMap<String, usize>,
}

#[derive(Debug, PartialEq, Eq)]
enum SizeViolation {
    TrackedGrew {
        path: String,
        observed: usize,
        ceiling: usize,
    },
    UntrackedTooLarge {
        path: String,
        observed: usize,
        threshold: usize,
    },
}

fn default_max_lines() -> usize {
    DEFAULT_MAX_LINES
}

#[test]
fn rust_source_files_do_not_grow_past_baseline() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let baseline_path = repo_root.join("config/rust-source-size-baseline.toml");
    let baseline = read_baseline(&baseline_path);

    let mut tracked_files = tracked_rust_files(&repo_root);
    tracked_files.sort();

    let mut size_violations = Vec::new();
    let mut stale_baseline = Vec::new();

    for path in &tracked_files {
        if is_excluded(path) {
            continue;
        }

        let file_path = repo_root.join(path);
        if !file_path.exists() {
            continue;
        }

        let line_count = count_lines(&file_path);
        let path_string = path.to_string_lossy().to_string();
        if let Some(violation) = classify_size(
            &path_string,
            line_count,
            baseline.files.get(&path_string).copied(),
            baseline.threshold,
        ) {
            size_violations.push(violation);
        }
    }

    let tracked_set = tracked_files.into_iter().collect::<BTreeSet<_>>();
    for (path, _) in baseline
        .files
        .iter()
        .filter(|(path, _)| !tracked_set.contains(&PathBuf::from(path.as_str())))
    {
        stale_baseline.push(path.clone());
    }

    if !stale_baseline.is_empty() {
        eprintln!(
            "Stale rust source-size baseline entries remain in {}:",
            baseline_path.display()
        );
        for path in stale_baseline {
            eprintln!("  - {path}");
        }
        eprintln!("These entries are informative only and do not block the check.");
    }

    let mut failures = size_violations
        .iter()
        .map(render_size_violation)
        .collect::<Vec<_>>();

    if let Some((base_ref, base_baseline)) = comparison_baseline(&repo_root) {
        failures.extend(baseline_relaxations(&base_baseline, &baseline).into_iter().map(
            |failure| {
                format!(
                    "Source-size ratchet was relaxed relative to {base_ref}: {failure}. Reduce or split the source file instead."
                )
            },
        ));
    }

    assert!(
        failures.is_empty(),
        "Rust source-size guard failed:\n{}",
        failures.join("\n")
    );
}

fn read_baseline(path: &Path) -> RustSourceBaseline {
    let text = fs::read_to_string(path)
        .unwrap_or_else(|err| panic!("failed to read baseline file {}: {err}", path.display()));
    toml::from_str(&text)
        .unwrap_or_else(|err| panic!("invalid baseline file {}: {err}", path.display()))
}

fn classify_size(
    path: &str,
    observed: usize,
    tracked_ceiling: Option<usize>,
    threshold: usize,
) -> Option<SizeViolation> {
    match tracked_ceiling {
        Some(ceiling) if observed > ceiling => Some(SizeViolation::TrackedGrew {
            path: path.to_string(),
            observed,
            ceiling,
        }),
        None if observed > threshold => Some(SizeViolation::UntrackedTooLarge {
            path: path.to_string(),
            observed,
            threshold,
        }),
        _ => None,
    }
}

fn render_size_violation(violation: &SizeViolation) -> String {
    match violation {
        SizeViolation::TrackedGrew {
            path,
            observed,
            ceiling,
        } => format!(
            "{path} grew to {observed} lines; its exact baseline is {ceiling}. Reduce or split the file; increasing the baseline is forbidden."
        ),
        SizeViolation::UntrackedTooLarge {
            path,
            observed,
            threshold,
        } => format!(
            "{path} has {observed} lines and is not baseline-tracked; the limit is {threshold}. Split the file instead of adding a baseline entry."
        ),
    }
}

fn comparison_baseline(repo_root: &Path) -> Option<(String, RustSourceBaseline)> {
    let base_ref = std::env::var("GITHUB_BASE_REF")
        .ok()
        .filter(|value| !value.is_empty())
        .map(|value| format!("origin/{value}"))
        .or_else(|| {
            let head = git_output(repo_root, &["rev-parse", "HEAD"])?;
            let origin_main = git_output(repo_root, &["rev-parse", "origin/main"])?;
            (head != origin_main).then_some("origin/main".to_string())
        })?;

    let object = format!("{base_ref}:config/rust-source-size-baseline.toml");
    let Some(text) = git_output(repo_root, &["show", &object]) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "CI could not read {object}; checkout history must include the pull request base"
        );
        return None;
    };
    let baseline = toml::from_str(&text)
        .unwrap_or_else(|err| panic!("invalid source-size baseline at {object}: {err}"));
    Some((base_ref, baseline))
}

fn git_output(repo_root: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .current_dir(repo_root)
        .args(args)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn baseline_relaxations(base: &RustSourceBaseline, current: &RustSourceBaseline) -> Vec<String> {
    let mut failures = Vec::new();
    if current.threshold > base.threshold {
        failures.push(format!(
            "global threshold increased from {} to {}",
            base.threshold, current.threshold
        ));
    }
    for (path, &ceiling) in &current.files {
        match base.files.get(path) {
            Some(&base_ceiling) if ceiling > base_ceiling => failures.push(format!(
                "{path} baseline increased from {base_ceiling} to {ceiling}"
            )),
            None => failures.push(format!(
                "{path} was added as a new baseline exception at {ceiling} lines"
            )),
            _ => {}
        }
    }
    failures
}

fn tracked_rust_files(repo_root: &Path) -> Vec<PathBuf> {
    let output = Command::new("git")
        .current_dir(repo_root)
        .arg("ls-files")
        .arg("*.rs")
        .output()
        .unwrap_or_else(|err| panic!("failed to run git ls-files: {err}"));

    assert!(
        output.status.success(),
        "`git ls-files '*.rs'` failed:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );

    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(PathBuf::from)
        .collect()
}

fn is_excluded(path: &Path) -> bool {
    let path_str = path.to_string_lossy();
    // Exclude apps/ and packages/ directories - they contain separate crates
    if path_str.starts_with("apps/") || path_str.starts_with("packages/") {
        return true;
    }
    let mut previous_artifacts = false;
    for component in path.components() {
        if let Component::Normal(part) = component {
            let part = part.to_str().unwrap_or("");
            if matches!(part, "target" | "node_modules" | ".git") {
                return true;
            }
            if previous_artifacts && part == "worktrees" {
                return true;
            }
            previous_artifacts = part == "artifacts";
        }
    }
    false
}

fn direct_host_clock_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"\b(?:std::time::)?SystemTime\s*::\s*now\s*\(|\b(?:chrono::)?(?:Utc|Local)\s*::\s*now\s*\(|\b(?:time::)?OffsetDateTime\s*::\s*now_utc\s*\(",
        )
        .unwrap()
    })
}

fn test_only_lines(source: &str) -> BTreeSet<usize> {
    let lines = uncommented_rust_lines(source);
    let cfg_test = Regex::new(r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]").unwrap();
    let mut test_lines = BTreeSet::new();

    for (index, line) in lines.iter().enumerate() {
        if !cfg_test.is_match(line) {
            continue;
        }

        let mut depth = 0isize;
        let mut started = false;
        for (body_index, body_line) in lines.iter().enumerate().skip(index + 1) {
            for character in body_line.chars() {
                match character {
                    '{' => {
                        depth += 1;
                        started = true;
                    }
                    '}' if started => depth -= 1,
                    _ => {}
                }
            }
            if started && depth == 0 {
                test_lines.extend(index..=body_index);
                break;
            }
            if !started && body_line.contains(';') {
                break;
            }
        }
    }

    test_lines
}

fn unannotated_host_clock_reads(source: &str) -> Vec<usize> {
    let lines = uncommented_rust_lines(source);
    let raw_lines = source.lines().collect::<Vec<_>>();
    let test_lines = test_only_lines(source);
    let mut violations = Vec::new();

    for (index, line) in lines.iter().enumerate() {
        if test_lines.contains(&index) || !direct_host_clock_re().is_match(line) {
            continue;
        }
        let annotated = [index.checked_sub(1), Some(index)]
            .into_iter()
            .flatten()
            .any(|line_index| raw_lines[line_index].contains("// host-clock:"));
        if !annotated {
            violations.push(index + 1);
        }
    }

    violations
}

#[test]
fn production_wall_clock_reads_require_host_clock_reasons() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let mut violations = Vec::new();

    for path in tracked_rust_files(&repo_root)
        .into_iter()
        .filter(|path| path.starts_with("src/"))
        .filter(|path| {
            let file = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            !path.components().any(|part| part.as_os_str() == "tests")
                && file != "tests.rs"
                && !file.ends_with("_tests.rs")
                && file != "tests_disabled.rs"
        })
    {
        let source_path = repo_root.join(&path);
        let source = fs::read_to_string(&source_path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", source_path.display()));
        violations.extend(
            unannotated_host_clock_reads(&source)
                .into_iter()
                .map(|line| format!("{}:{line}", path.display())),
        );
    }

    assert!(
        violations.is_empty(),
        "Production wall-clock reads require a preceding `// host-clock:` reason:\n{}",
        violations.join("\n")
    );
}

#[test]
fn host_clock_guard_detects_unannotated_reads_but_ignores_test_fixtures() {
    assert_eq!(
        unannotated_host_clock_reads("fn production() { SystemTime::now(); }"),
        [1]
    );
    assert!(unannotated_host_clock_reads(
        "// host-clock: external expiry\nOffsetDateTime::now_utc();"
    )
    .is_empty());
    assert!(unannotated_host_clock_reads(
        "#[cfg(test)]\nmod tests {\n    fn fixture() { Utc::now(); }\n}"
    )
    .is_empty());
}

fn count_lines(path: &Path) -> usize {
    let source = fs::read_to_string(path)
        .unwrap_or_else(|err| panic!("failed to read {}: {err}", path.display()));
    source.lines().count()
}

#[test]
fn line_count_includes_a_final_line_without_a_trailing_newline() {
    let temp = tempfile::NamedTempFile::new().expect("create temporary Rust source");
    fs::write(temp.path(), "first\nsecond").expect("write temporary Rust source");

    assert_eq!(count_lines(temp.path()), 2);
}

#[test]
fn tracked_file_above_its_exact_ceiling_fails() {
    assert_eq!(
        classify_size("src/large.rs", 101, Some(100), DEFAULT_MAX_LINES),
        Some(SizeViolation::TrackedGrew {
            path: "src/large.rs".to_string(),
            observed: 101,
            ceiling: 100,
        })
    );
}

#[test]
fn tracked_file_at_its_exact_ceiling_passes() {
    assert_eq!(
        classify_size("src/large.rs", 100, Some(100), DEFAULT_MAX_LINES),
        None
    );
}

#[test]
fn untracked_file_at_or_below_the_global_threshold_passes() {
    assert_eq!(
        classify_size("src/bounded.rs", DEFAULT_MAX_LINES, None, DEFAULT_MAX_LINES),
        None
    );
}

#[test]
fn baseline_values_cannot_be_increased_or_added() {
    let base = RustSourceBaseline {
        threshold: 1500,
        files: BTreeMap::from([("src/existing.rs".to_string(), 2000)]),
    };
    let relaxed = RustSourceBaseline {
        threshold: 1501,
        files: BTreeMap::from([
            ("src/existing.rs".to_string(), 2001),
            ("src/new.rs".to_string(), 1600),
        ]),
    };

    assert_eq!(baseline_relaxations(&base, &relaxed).len(), 3);
}

#[test]
fn lowering_a_baseline_preserves_the_ratchet() {
    let base = RustSourceBaseline {
        threshold: 1500,
        files: BTreeMap::from([("src/existing.rs".to_string(), 2000)]),
    };
    let tightened = RustSourceBaseline {
        threshold: 1400,
        files: BTreeMap::from([("src/existing.rs".to_string(), 1900)]),
    };

    assert!(baseline_relaxations(&base, &tightened).is_empty());
}

/// Explicit exception list for known false positives.
/// These paths are intentionally excluded from orphan detection.
/// Add to this list only after confirming the file is truly unreachable by design.
const ORPHAN_EXCEPTIONS: &[&str] = &[];

/// A single `mod name;` (or `#[path = ...] mod name;`) declaration discovered
/// in a source file. `path_attr` is `Some` when the declaration is annotated
/// with `#[path = "..."]`, in which case that explicit path (resolved relative
/// to the declaring file) identifies the module's source file.
struct ModDecl {
    name: String,
    path_attr: Option<String>,
}

fn mod_decl_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `mod name;` — a file/module declaration. Requires a trailing `;` so
        // that inline `mod name { ... }` blocks (which carry no separate source
        // file) are never treated as a file reference. Visibility prefixes
        // (`pub`, `pub(crate)`, `pub(super)`, ...) and preceding `#[...]`
        // attributes are tolerated and ignored.
        Regex::new(
            r"(?x)^\s*
            (?:pub\s*(?:\([^)]*\))?\s*)?
            mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;",
        )
        .unwrap()
    })
}

fn path_attr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Matches `#[path = "rel/path.rs"]`. Intentionally NOT a raw string so
        // the bracket is a real regex escape rather than a literal backslash.
        Regex::new(r#"#\s*\[\s*path\s*=\s*"([^"]+)"\s*\]"#).unwrap()
    })
}

fn attr_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"#\s*\[[^\]]*\]").unwrap())
}

/// Remove line and nested block comments while preserving quoted strings.
///
/// This is deliberately a narrow lexical pass, not a Rust parser. It is enough
/// to prevent commented-out `mod` and `#[path]` text from being treated as live
/// declarations, including when a block comment spans several lines.
fn uncommented_rust_lines(content: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut block_depth = 0usize;

    for raw_line in content.lines() {
        let chars: Vec<char> = raw_line.chars().collect();
        let mut output = String::new();
        let mut index = 0usize;
        let mut in_string = false;
        let mut escaped = false;

        while index < chars.len() {
            let current = chars[index];
            let next = chars.get(index + 1).copied();

            if block_depth > 0 {
                if current == '/' && next == Some('*') {
                    block_depth += 1;
                    index += 2;
                } else if current == '*' && next == Some('/') {
                    block_depth -= 1;
                    index += 2;
                } else {
                    index += 1;
                }
                continue;
            }

            if in_string {
                output.push(current);
                if escaped {
                    escaped = false;
                } else if current == '\\' {
                    escaped = true;
                } else if current == '"' {
                    in_string = false;
                }
                index += 1;
                continue;
            }

            if current == '"' {
                in_string = true;
                output.push(current);
                index += 1;
            } else if current == '/' && next == Some('/') {
                break;
            } else if current == '/' && next == Some('*') {
                block_depth += 1;
                index += 2;
            } else {
                output.push(current);
                index += 1;
            }
        }

        lines.push(output);
    }

    lines
}

/// Parse the `mod` declarations out of a source file's content, with proper
/// word-boundary matching and comment/attribute awareness.
///
/// This is the core anti-fabrication routine: a declaration is only recognized
/// as an exact module name (`mod foo;` does not match a lookup for `foobar`),
/// commented-out declarations are ignored, and `#[path = ...]` attributes are
/// captured so the explicit file location can be resolved.
fn parse_mod_decls(content: &str) -> Vec<ModDecl> {
    let mut decls = Vec::new();
    let mut pending_path: Option<String> = None;
    let path_re = path_attr_re();
    let mod_re = mod_decl_re();
    let attr_re = attr_token_re();

    for uncommented_line in uncommented_rust_lines(content) {
        let raw_line = uncommented_line.as_str();
        // A `#[path = "..."]` attribute applies to the very next `mod` decl.
        if let Some(cap) = path_re.captures(raw_line) {
            pending_path = Some(cap.get(1).unwrap().as_str().to_string());
        }
        // Drop `#[...]` attribute tokens (e.g. `#[cfg(test)]`) so they don't
        // interfere with the `mod` regex. The `path` attribute was already
        // captured above.
        let stripped = attr_re.replace_all(raw_line, "");

        if let Some(cap) = mod_re.captures(&stripped) {
            let name = cap.get(1).unwrap().as_str().to_string();
            decls.push(ModDecl {
                name,
                path_attr: pending_path.take(),
            });
        } else {
            // A non-attribute, non-comment code line ends any pending path
            // attribute (it only ever applies to the immediately following decl).
            let trimmed = raw_line.trim();
            if !trimmed.starts_with('#') && !trimmed.is_empty() {
                pending_path = None;
            }
        }
    }
    decls
}

/// A crate root owns its own directory: its submodules live in the same
/// directory rather than a sibling `name/` directory.
///   * `src/main.rs` / `src/lib.rs` -> `src/`
///   * a direct integration test root `tests/foo.rs` -> `tests/`
fn is_crate_root(relative: &Path) -> bool {
    let s = relative.to_string_lossy();
    if s == "src/main.rs" || s == "src/lib.rs" {
        return true;
    }
    if let Some(rest) = s.strip_prefix("tests/") {
        return !rest.contains('/') && rest.ends_with(".rs");
    }
    false
}

/// The directory a submodule declared in `declaring_file` resolves within.
///
/// In Rust a *directory* module (`foo/mod.rs`) owns the `foo/` directory, while
/// a *file* module (`foo.rs`) owns the sibling `foo/` directory. Mixing these
/// up is exactly how orphaned files slip through, so we distinguish them by the
/// declaring file's own name, except for crate roots:
///   * `src/dispatch/mod.rs`  -> `src/dispatch/`
///   * `src/ledger.rs`        -> `src/ledger/`
///   * `src/main.rs`          -> `src/`          (crate root)
///   * `tests/gah_cli.rs`     -> `tests/`        (crate root)
fn module_dir(declaring_file: &Path, repo_root: &Path) -> PathBuf {
    let parent = declaring_file.parent().unwrap_or_else(|| Path::new("."));
    let relative = strip_repo_prefix(declaring_file, repo_root);
    if is_crate_root(&relative) {
        return parent.to_path_buf();
    }
    match declaring_file.file_stem().and_then(|s| s.to_str()) {
        Some("mod") => parent.to_path_buf(),
        Some(stem) => parent.join(stem),
        None => parent.to_path_buf(),
    }
}

/// Resolve a module declaration to the absolute source-file path it refers to,
/// or `None` if no tracked file corresponds to it.
fn resolve_module(
    declaring_file: &Path,
    decl: &ModDecl,
    repo_root: &Path,
    all_files: &[PathBuf],
) -> Option<PathBuf> {
    // `#[path = "..."]` is resolved relative to the directory of the source
    // file that carries the attribute (Rust's rule), independent of whether the
    // declaring module is a file module or a directory module.
    let file_dir = declaring_file.parent()?;

    // Candidate locations, in resolution priority (Rust prefers the file
    // module `<name>.rs` over the directory module `<name>/mod.rs`).
    let candidates: Vec<PathBuf> = if let Some(path_attr) = &decl.path_attr {
        let mut p = file_dir.join(path_attr);
        if p.extension().is_none() {
            p = p.with_extension("rs");
        }
        vec![p]
    } else {
        let mdir = module_dir(declaring_file, repo_root);
        vec![
            mdir.join(format!("{}.rs", decl.name)),
            mdir.join(decl.name.clone()).join("mod.rs"),
        ]
    };

    for cand in candidates {
        let rel = strip_repo_prefix(&cand, repo_root);
        if all_files.contains(&rel) {
            return Some(cand);
        }
    }
    None
}

fn strip_repo_prefix(path: &Path, repo_root: &Path) -> PathBuf {
    path.strip_prefix(repo_root).unwrap_or(path).to_path_buf()
}

/// Compute the set of source files reachable from every crate root by following
/// module declarations (`mod` + `#[path]`).
///
/// Crate roots:
///   * `src/main.rs` and `src/lib.rs` (the lib/bin crate)
///   * every direct `src/bin/*.rs` file (Cargo auto-discovers each as its own
///     binary crate root, same as an explicit `[[bin]]` entry in Cargo.toml)
///   * every direct `tests/*.rs` integration-test root
///
/// A `.rs` file nested under `tests/<subdir>/` is only reachable if some test
/// root declares the `<subdir>` module (e.g. `mod support;` in `tests/gah_cli.rs`)
/// and the file is then reachable through that subtree's `mod` declarations — the
/// exact PR #325 scenario (an unreferenced test file cargo silently ignores).
fn compute_reachable(repo_root: &Path, all_files: &[PathBuf]) -> BTreeSet<PathBuf> {
    let mut reachable: BTreeSet<PathBuf> = BTreeSet::new();
    let mut queue: Vec<PathBuf> = Vec::new();

    for root in [PathBuf::from("src/main.rs"), PathBuf::from("src/lib.rs")] {
        if all_files.contains(&root) {
            queue.push(repo_root.join(&root));
        }
    }

    for f in all_files {
        let s = f.to_string_lossy();
        if let Some(rest) = s.strip_prefix("tests/") {
            if !rest.contains('/') && rest.ends_with(".rs") {
                queue.push(repo_root.join(f));
            }
        }
        if let Some(rest) = s.strip_prefix("src/bin/") {
            if !rest.contains('/') && rest.ends_with(".rs") {
                queue.push(repo_root.join(f));
            }
        }
    }

    while let Some(file) = queue.pop() {
        if !reachable.insert(file.clone()) {
            continue;
        }
        if let Ok(content) = fs::read_to_string(&file) {
            for decl in parse_mod_decls(&content) {
                if let Some(target) = resolve_module(&file, &decl, repo_root, all_files) {
                    queue.push(target);
                }
            }
        }
    }

    reachable
}

/// Check if a source file is reachable from a crate root.
///
/// `path` may be either absolute or relative to the repository; it is normalized
/// against `repo_root` before lookup so that callers passing git-tracked relative
/// paths (as the `all_rust_modules_are_reachable_from_crate_roots` test does) and
/// callers passing absolute fixture paths (as the isolation tests do) both work.
fn is_reachable_from_crate(path: &Path, repo_root: &Path, all_files: &[PathBuf]) -> bool {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        repo_root.join(path)
    };
    compute_reachable(repo_root, all_files).contains(&abs)
}

#[test]
fn all_rust_modules_are_reachable_from_crate_roots() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));

    // Collect all tracked .rs files under src/ and nested integration-test module directories
    let all_rust_files = tracked_rust_files(&repo_root);
    let reachable = compute_reachable(&repo_root, &all_rust_files);
    let mut orphaned = Vec::new();

    for path in &all_rust_files {
        if is_excluded(path) {
            continue;
        }

        // Skip exception list
        let path_str = path.to_string_lossy();
        if ORPHAN_EXCEPTIONS.contains(&path_str.as_ref()) {
            continue;
        }

        if !reachable.contains(&repo_root.join(path)) {
            let relative = path.strip_prefix(&repo_root).unwrap_or(path);
            let relative_str = relative.to_string_lossy().to_string();
            orphaned.push((relative_str, find_expected_declaration(path, &repo_root)));
        }
    }

    if !orphaned.is_empty() {
        let mut msg = "Orphaned Rust modules detected:\n".to_string();
        for (path, expected) in &orphaned {
            msg.push_str(&format!("  {path} is not declared. {expected}\n"));
        }
        panic!("{msg}");
    }
}

/// Find the expected declaration for an orphaned file
fn find_expected_declaration(path: &Path, repo_root: &Path) -> String {
    let relative = path.strip_prefix(repo_root).unwrap_or(path);
    let relative_str = relative.to_string_lossy();

    if relative_str.starts_with("src/") {
        let components: Vec<&str> = relative_str
            .strip_prefix("src/")
            .unwrap_or("")
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();

        if components.is_empty() {
            return "Unknown location".to_string();
        }

        let file_name = components.last().unwrap();
        let is_mod_rs = *file_name == "mod.rs";

        if is_mod_rs && components.len() >= 2 {
            // For mod.rs files - the parent directory needs to be declared
            let dir_name = components[components.len() - 2];
            if components.len() == 2 {
                format!("Add `mod {dir_name};` to src/main.rs or src/lib.rs")
            } else {
                let grandparent = &components[..components.len() - 2];
                format!(
                    "Add `mod {dir_name};` to src/{}/mod.rs",
                    grandparent.join("/")
                )
            }
        } else {
            // For regular files - strip .rs extension for the module name
            let module_name = file_name.strip_suffix(".rs").unwrap_or(file_name);
            if components.len() == 1 {
                format!("Add `mod {module_name};` to src/main.rs or src/lib.rs")
            } else {
                let parent = &components[..components.len() - 1];
                format!(
                    "Add `mod {module_name};` to src/{}/mod.rs",
                    parent.join("/")
                )
            }
        }
    } else if relative_str.starts_with("tests/") {
        let components: Vec<&str> = relative_str
            .strip_prefix("tests/")
            .unwrap_or("")
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();

        if components.len() >= 2 {
            let subdir = components[0];
            format!("Add `mod {subdir};` to a test root in tests/ like gah_cli.rs")
        } else {
            "Unknown test location".to_string()
        }
    } else {
        "Unknown location".to_string()
    }
}

/// PR #325 scenario: an unreferenced integration-test file nested under a
/// `tests/` subdirectory must be flagged as orphaned. Cargo silently ignores
/// such files — a test root (`tests/*.rs`) only compiles a subdirectory when
/// it declares it as a module.
#[test]
fn orphaned_nested_test_file_is_detected() {
    use std::fs::File;
    use std::io::Write;

    let temp = tempfile::tempdir().unwrap();
    let repo_root = temp.path();
    let tests_dir = repo_root.join("tests");
    std::fs::create_dir(&tests_dir).unwrap();

    // A real test root that declares nothing about the orphaned subtree.
    let mut gah_cli = File::create(tests_dir.join("gah_cli.rs")).unwrap();
    writeln!(gah_cli, "fn smoke() {{}}").unwrap();

    // An undeclared nested test file — the exact cargo-ignored shape.
    let orphan_dir = tests_dir.join("orphaned");
    std::fs::create_dir(&orphan_dir).unwrap();
    let mut orphan = File::create(orphan_dir.join("foo.rs")).unwrap();
    writeln!(orphan, "#[test]\nfn test_orphan() {{}}").unwrap();

    let all_files = vec![
        PathBuf::from("tests/gah_cli.rs"),
        PathBuf::from("tests/orphaned/foo.rs"),
    ];

    assert!(
        !is_reachable_from_crate(&orphan_dir.join("foo.rs"), repo_root, &all_files),
        "an undeclared nested test file must be flagged as orphaned (PR #325)"
    );
}

/// PR #378 scenario: a `src/` module that no crate root declares must be
/// flagged as orphaned, while a properly declared sibling module stays reachable.
#[test]
fn undeclared_src_module_is_detected() {
    use std::fs::File;
    use std::io::Write;

    let temp = tempfile::tempdir().unwrap();
    let repo_root = temp.path();
    let src_dir = repo_root.join("src");
    std::fs::create_dir(&src_dir).unwrap();
    std::fs::create_dir(src_dir.join("routing")).unwrap();

    let mut main_rs = File::create(src_dir.join("main.rs")).unwrap();
    writeln!(main_rs, "fn main() {{}}").unwrap();
    writeln!(main_rs, "mod config;").unwrap();

    let mut config = File::create(src_dir.join("config.rs")).unwrap();
    writeln!(config, "// declared").unwrap();

    let mut diagnostics = File::create(src_dir.join("routing/diagnostics.rs")).unwrap();
    writeln!(diagnostics, "// undeclared").unwrap();

    let all_files = vec![
        PathBuf::from("src/main.rs"),
        PathBuf::from("src/config.rs"),
        PathBuf::from("src/routing/diagnostics.rs"),
    ];

    assert!(
        is_reachable_from_crate(&src_dir.join("config.rs"), repo_root, &all_files),
        "a properly declared src module must be reachable"
    );
    assert!(
        !is_reachable_from_crate(
            &src_dir.join("routing/diagnostics.rs"),
            repo_root,
            &all_files
        ),
        "an undeclared src submodule must be flagged as orphaned (PR #378)"
    );
}

/// A module reachable through a `tests/` root declaring a subdirectory (as
/// `gah_cli.rs` does for `support`) must NOT be flagged as orphaned.
#[test]
fn declared_nested_test_module_is_reachable() {
    use std::fs::File;
    use std::io::Write;

    let temp = tempfile::tempdir().unwrap();
    let repo_root = temp.path();
    let tests_dir = repo_root.join("tests");
    std::fs::create_dir(&tests_dir).unwrap();
    std::fs::create_dir(tests_dir.join("support")).unwrap();

    let mut gah_cli = File::create(tests_dir.join("gah_cli.rs")).unwrap();
    writeln!(gah_cli, "mod support;").unwrap();

    let mut support_mod = File::create(tests_dir.join("support/mod.rs")).unwrap();
    writeln!(support_mod, "pub mod fake_ledger;").unwrap();

    let mut fake_ledger = File::create(tests_dir.join("support/fake_ledger.rs")).unwrap();
    writeln!(fake_ledger, "// support helper").unwrap();

    let all_files = vec![
        PathBuf::from("tests/gah_cli.rs"),
        PathBuf::from("tests/support/mod.rs"),
        PathBuf::from("tests/support/fake_ledger.rs"),
    ];

    assert!(
        is_reachable_from_crate(
            &tests_dir.join("support/fake_ledger.rs"),
            repo_root,
            &all_files
        ),
        "a test module declared through a test-root subtree must be reachable"
    );
}

/// `mod foobar;` must not satisfy a lookup for the module `foo`: the declaration
/// parser matches exact module names via word boundaries, so prefix substrings
/// do not produce false "declared" results (anti-fabrication guarantee).
#[test]
fn module_declaration_match_is_not_a_prefix_substring() {
    let content = "mod foo;\n\
        // mod bar;\n\
        mod foobar;\n\
        /* mod baz; */\n\
        /*\n\
        mod hidden_across_lines;\n\
        #[path = \"wrong.rs\"]\n\
        */\n\
        pub mod qux;\n\
        mod quux { }\n";
    let decls = parse_mod_decls(content);
    let names: Vec<&str> = decls.iter().map(|d| d.name.as_str()).collect();

    assert_eq!(
        names,
        vec!["foo", "foobar", "qux"],
        "only live file-module declarations should be parsed, as exact names"
    );
    assert!(
        decls.iter().all(|decl| decl.path_attr.is_none()),
        "a commented path attribute must not leak onto the next live module"
    );
}

/// `#[path = \"...\"]` attributes are recognized and bound to the following
/// `mod` declaration, so explicit file locations are honored by resolution.
#[test]
fn module_declaration_recognizes_path_attribute() {
    let content = "#[cfg(test)]\n#[path = \"decision/tests.rs\"]\nmod tests;\n";
    let decls = parse_mod_decls(content);

    assert_eq!(decls.len(), 1);
    assert_eq!(decls[0].name, "tests");
    assert_eq!(
        decls[0].path_attr.as_deref(),
        Some("decision/tests.rs"),
        "the #[path] attribute must be captured for the following mod decl"
    );
}

/// Extracts the `gateway-target-mapping:start`/`:end` block from
/// scripts/install-linux.sh verbatim and evaluates it under bash for each
/// role, asserting only the array assignment (no file I/O happens -- the
/// block just defines `gateway_env_files`/`upsert_*` and neither is
/// called). Regression test for issue #919: a central install must upsert
/// TDAI gateway creds into *both* /etc/gah/server.env and
/// ~/.config/gah/gah-loop.env, since central runs its own gah-loop@.service
/// alongside gah-server.service; a worker install only has the latter.
#[test]
fn install_linux_gateway_mapping_writes_both_targets_for_central() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script = fs::read_to_string(repo_root.join("scripts/install-linux.sh")).unwrap();
    let start = script
        .find("# gateway-target-mapping:start")
        .expect("install-linux.sh must carry the gateway-target-mapping:start marker");
    let end_marker = start
        + script[start..]
            .find("# gateway-target-mapping:end")
            .expect("install-linux.sh must carry the gateway-target-mapping:end marker");
    let end = script[end_marker..]
        .find('\n')
        .map(|i| end_marker + i)
        .unwrap_or(script.len());
    let block = &script[start..end];

    for (role, want) in [
        (
            "central",
            vec![
                "/tmp/gah-src-test/server.env",
                "/tmp/gah-src-test/home/.config/gah/gah-loop.env",
            ],
        ),
        // #1318: standalone runs the same local control plane (server unit plus
        // its own dispatch loop), so it must map both gateway targets exactly
        // like central.
        (
            "standalone",
            vec![
                "/tmp/gah-src-test/server.env",
                "/tmp/gah-src-test/home/.config/gah/gah-loop.env",
            ],
        ),
        (
            "worker",
            vec!["/tmp/gah-src-test/home/.config/gah/gah-loop.env"],
        ),
    ] {
        let probe = format!(
            "role={role}\nserver_env_file=/tmp/gah-src-test/server.env\nHOME=/tmp/gah-src-test/home\n{block}\nprintf '%s\\n' \"${{gateway_env_files[@]}}\"\n"
        );
        let output = Command::new("bash")
            .arg("-c")
            .arg(&probe)
            .output()
            .expect("bash must be runnable");
        assert!(
            output.status.success(),
            "role={role} stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let got: Vec<&str> = std::str::from_utf8(&output.stdout)
            .unwrap()
            .trim_end()
            .lines()
            .collect();
        assert_eq!(
            got, want,
            "role={role} gateway target mapping regressed (issue #919)"
        );
    }
}

fn extract_marked_block<'a>(script: &'a str, marker: &str, script_path: &str) -> &'a str {
    let start_marker = format!("# {marker}:start");
    let end_marker = format!("# {marker}:end");
    let start = script
        .find(&start_marker)
        .unwrap_or_else(|| panic!("{script_path} must carry the {start_marker} marker"));
    let end_marker_pos = start
        + script[start..]
            .find(&end_marker)
            .unwrap_or_else(|| panic!("{script_path} must carry the {end_marker} marker"));
    let end = script[end_marker_pos..]
        .find('\n')
        .map(|i| end_marker_pos + i)
        .unwrap_or(script.len());
    &script[start..end]
}

#[test]
fn standalone_service_restart_and_start_failures_report_journal() {
    let script_path = "scripts/install-linux.sh";
    let script =
        fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(script_path)).unwrap();
    let block = extract_marked_block(&script, "server-service-start", script_path);
    for (role, failure) in [
        ("standalone", "none"),
        ("central", "none"),
        ("standalone", "enable"),
        ("standalone", "restart"),
        ("standalone", "inactive"),
        // A service that starts but crash-loops (Restart=always) must be a
        // failure too, with the same journal diagnostics (#1330).
        ("standalone", "crashloop"),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let log = temp.path().join("systemctl.log");
        let harness = format!(
            "set -euo pipefail\nrole={role}\nfail={failure}\nlog={}\n\
systemctl() {{\n  printf '%s\\n' \"$*\" >> \"$log\"\n  case \"$*\" in\n\
    'show -p NRestarts --value gah-server.service') if [ \"$fail\" = crashloop ]; then printf '1\\n'; else printf '0\\n'; fi ;;\n  esac\n}}\n\
sudo() {{\n  printf '%s\\n' \"sudo $*\" >> \"$log\"\n  case \"$*\" in\n\
    'systemctl enable --now gah-server.service') [ \"$fail\" != enable ] ;;\n\
    'systemctl restart gah-server.service') [ \"$fail\" != restart ] ;;\n\
    'systemctl is-active --quiet gah-server.service') [ \"$fail\" != inactive ] ;;\n  esac\n}}\n\
sleep() {{ :; }}\n{block}\n",
            log.display()
        );
        let result = Command::new("bash")
            .arg("-c")
            .arg(harness)
            .output()
            .unwrap();
        let calls = fs::read_to_string(log).unwrap();
        assert_eq!(
            result.status.success(),
            failure == "none",
            "{role} {failure}"
        );
        assert_eq!(
            calls.contains("systemctl restart gah-server.service"),
            role == "standalone" && failure != "enable",
            "{role} {failure}: {calls}"
        );
        if failure != "none" {
            assert!(
                calls.contains("systemctl status --no-pager gah-server.service"),
                "{role} {failure}: {calls}"
            );
            assert!(
                calls.contains("journalctl -u gah-server.service -n 50 --no-pager"),
                "{role} {failure}: {calls}"
            );
        } else {
            assert!(
                !calls.contains("journalctl"),
                "{role} success must not report diagnostics: {calls}"
            );
        }
    }
}

#[test]
fn standalone_rebinds_an_existing_server_env() {
    let script_path = "scripts/install-linux.sh";
    let script =
        fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(script_path)).unwrap();
    let block = extract_marked_block(&script, "server-env-config", script_path);
    for (role, override_host, expected_host) in [
        ("standalone", None, "127.0.0.1"),
        ("standalone", Some("10.0.0.5"), "10.0.0.5"),
        ("central", None, "100.118.97.79"),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let env_file = temp.path().join("server.env");
        fs::write(&env_file, "HOST=100.118.97.79\nPORT=3773\n").unwrap();
        let block = block.replace("/etc/gah/server.env", env_file.to_str().unwrap());
        let harness = format!(
            "set -euo pipefail\nrole={role}\nHOME={}\nGAH={}\nsudo() {{ if [[ \"$1\" == */gah ]]; then shift; \"$GAH\" \"$@\"; else \"$@\"; fi; }}\n{block}\n",
            temp.path().display(),
            env!("CARGO_BIN_EXE_gah")
        );
        let mut command = Command::new("bash");
        command.arg("-c").arg(harness);
        if let Some(host) = override_host {
            command.env("PARASAUR_SERVER_HOST", host);
        } else {
            command.env_remove("PARASAUR_SERVER_HOST");
        }
        let result = command.output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let contents = fs::read_to_string(&env_file).unwrap();
        assert!(
            contents.contains(&format!("HOST={expected_host}"))
                || contents.contains(&format!("HOST=\"{expected_host}\"")),
            "{contents}"
        );
        assert!(contents.contains("PORT=3773"), "{contents}");
    }
}

/// Extracts the `gateway-url-default:start`/`:end` block from each install
/// script and evaluates it under bash with a worker-local Tailscale address
/// that differs from the configured central node. Regression test for issue
/// #947: an unset `PARASAUR_GATEWAY_URL` must reuse the existing central-node host,
/// never the worker's own Tailscale address, while explicit overrides remain
/// untouched.
#[test]
fn install_linux_defaults_gateway_url_to_central_host() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script_path = "scripts/install-linux.sh";
    let script = fs::read_to_string(repo_root.join(script_path)).unwrap();
    let block = extract_marked_block(&script, "gateway-url-default", script_path);

    let tmp = std::env::temp_dir().join(format!(
        "gah-src-test-tailscale-{}-{}",
        script_path.replace('/', "_"),
        std::process::id()
    ));
    fs::create_dir_all(&tmp).unwrap();
    let home = tmp.join("home");
    let config_dir = home.join(".config/gah");
    fs::create_dir_all(&config_dir).unwrap();
    fs::write(
        config_dir.join("config.toml"),
        "[defaults]\nregistry_central_url = \"http://100.118.97.79\"\n",
    )
    .unwrap();

    let fake_tailscale = tmp.join("tailscale");
    support::write_executable(&fake_tailscale, "#!/bin/sh\necho 100.109.87.86\n");

    let run = |extra: &str| {
        let probe = format!(
            "PATH=\"{}:$PATH\"\nHOME=\"{}\"\n{extra}\n{block}\nprintf '%s' \"$PARASAUR_GATEWAY_URL\"\n",
            tmp.display(),
            home.display()
        );
        Command::new("bash").arg("-c").arg(&probe).output().unwrap()
    };

    let defaulted = run("unset PARASAUR_GATEWAY_URL");
    assert!(
        defaulted.status.success(),
        "{script_path} stderr: {}",
        String::from_utf8_lossy(&defaulted.stderr)
    );
    assert_eq!(
            String::from_utf8_lossy(&defaulted.stdout),
            "http://100.118.97.79:8420",
            "{script_path} must select the central host, never the worker-local Tailscale address (issue #947)"
        );

    fs::remove_file(config_dir.join("config.toml")).unwrap();
    let explicit = run("PARASAUR_GATEWAY_URL=http://central-node.example:9443");
    assert!(
        explicit.status.success(),
        "{script_path} explicit override stderr: {}",
        String::from_utf8_lossy(&explicit.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&explicit.stdout),
        "http://central-node.example:9443",
        "{script_path} must preserve an explicit PARASAUR_GATEWAY_URL override"
    );

    let missing = run("unset PARASAUR_GATEWAY_URL");
    assert!(
            !missing.status.success(),
            "{script_path} must fail rather than use the worker's own Tailscale address when no central is configured"
        );
    assert!(
        String::from_utf8_lossy(&missing.stderr)
            .contains("a worker cannot infer which Tailscale peer hosts the gateway"),
        "{script_path} missing-central stderr: {}",
        String::from_utf8_lossy(&missing.stderr)
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn install_linux_prefers_the_tailnet_bind_host() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script_path = "scripts/install-linux.sh";
    let script = fs::read_to_string(repo_root.join(script_path)).unwrap();
    let block = extract_marked_block(&script, "server-host-default", script_path);
    let tmp = std::env::temp_dir().join(format!("gah-src-test-bind-{}", std::process::id()));
    fs::create_dir_all(&tmp).unwrap();
    let fake_gah = tmp.join("gah");
    support::write_executable(
        &fake_gah,
        "#!/bin/sh\n[ \"$1\" = tailscale-ip ] && echo 100.118.97.79\n",
    );

    let run = |host: Option<&str>, path: &Path, role: &str| {
        let host = host
            .map(|value| format!("PARASAUR_SERVER_HOST={value}"))
            .unwrap_or_else(|| "unset PARASAUR_SERVER_HOST".to_string());
        Command::new("bash")
            .arg("-c")
            .arg(format!(
                "PATH=\"{}:{}\"\n{host}\nrole={role}\n{block}\nprintf '%s' \"$server_host\"",
                path.display(),
                std::env::var("PATH").unwrap_or_default()
            ))
            .output()
            .unwrap()
    };

    // Networked installs keep the tailnet bind host (issue #643 behavior).
    assert_eq!(
        String::from_utf8_lossy(&run(None, &tmp, "central").stdout),
        "100.118.97.79"
    );
    assert_eq!(
        String::from_utf8_lossy(&run(Some("10.0.0.5"), &tmp, "central").stdout),
        "10.0.0.5"
    );
    let empty = tmp.join("empty");
    fs::create_dir_all(&empty).unwrap();
    let unavailable_gah = empty.join("gah");
    support::write_executable(&unavailable_gah, "#!/bin/sh\nexit 1\n");
    assert_eq!(
        String::from_utf8_lossy(&run(None, &empty, "central").stdout),
        "127.0.0.1"
    );
    // #1318: a standalone install binds loopback even when `gah tailscale-ip`
    // would answer, so no tailnet or LAN interface is ever exposed.
    assert_eq!(
        String::from_utf8_lossy(&run(None, &tmp, "standalone").stdout),
        "127.0.0.1"
    );
    assert_eq!(
        String::from_utf8_lossy(&run(Some("10.0.0.5"), &tmp, "standalone").stdout),
        "10.0.0.5",
        "an explicit PARASAUR_SERVER_HOST override still wins for standalone"
    );
    fs::remove_dir_all(tmp).unwrap();
}

/// #1318: a standalone install must not install, configure, prompt for, or
/// require Tailscale. The tailscale-dns-guard block in install-linux.sh is
/// evaluated verbatim under bash for each role with fake `tailscale` and
/// `sudo` executables on PATH; standalone must invoke neither, while the
/// networked roles keep the MagicDNS preference (issue #643-era behavior).
#[test]
fn standalone_install_never_touches_tailscale() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script_path = "scripts/install-linux.sh";
    let script = fs::read_to_string(repo_root.join(script_path)).unwrap();
    let block = extract_marked_block(&script, "tailscale-dns-guard", script_path);
    let tmp = std::env::temp_dir().join(format!("gah-src-test-tsdns-{}", std::process::id()));
    fs::create_dir_all(&tmp).unwrap();
    support::write_executable(&tmp.join("tailscale"), "#!/bin/sh\necho tailscale-called\n");
    support::write_executable(&tmp.join("sudo"), "#!/bin/sh\necho sudo-called\n");

    let run = |role: &str| {
        Command::new("bash")
            .arg("-c")
            .arg(format!(
                "PATH=\"{}:{}\"\nrole={role}\n{block}\n",
                tmp.display(),
                std::env::var("PATH").unwrap_or_default()
            ))
            .output()
            .unwrap()
    };

    let standalone = run("standalone");
    assert!(standalone.status.success());
    assert!(
        String::from_utf8_lossy(&standalone.stdout)
            .trim()
            .is_empty(),
        "standalone must not invoke tailscale or sudo"
    );
    for role in ["central", "worker"] {
        let networked = run(role);
        assert!(networked.status.success());
        assert_eq!(
            String::from_utf8_lossy(&networked.stdout).trim(),
            "sudo-called",
            "role={role} must keep the MagicDNS preference"
        );
    }
    fs::remove_dir_all(tmp).unwrap();
}
