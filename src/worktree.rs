use crate::runner::PipeCapture;
use anyhow::{Context, Result};
use fs2::FileExt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::process::{Child, ChildStderr, ChildStdout, ExitStatus, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const GIT_TIMEOUT: Duration = Duration::from_secs(300);
const GIT_NETWORK_ATTEMPTS: u8 = 2;
#[cfg(not(test))]
const GIT_NETWORK_RETRY_BACKOFF: Duration = Duration::from_secs(10);

/// Return true only for transport failures that are normally transient.
///
/// Authentication, authorization, non-fast-forward, and ordinary git errors
/// deliberately do not match: retrying them would hide a real configuration
/// or repository problem behind a pointless delay.
pub fn is_transient_network_error(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    [
        "connection timed out",
        "connection reset",
        "could not resolve host",
        "early eof",
        "tls handshake timeout",
        "ssh_exchange_identification",
    ]
    .iter()
    .any(|signature| text.contains(signature))
}

fn git_network_retry_backoff() -> Duration {
    #[cfg(test)]
    {
        Duration::ZERO
    }
    #[cfg(not(test))]
    {
        GIT_NETWORK_RETRY_BACKOFF
    }
}

fn retry_transient_git_network<T>(
    operation: &str,
    mut attempt: impl FnMut() -> Result<T>,
) -> Result<T> {
    for number in 1..=GIT_NETWORK_ATTEMPTS {
        match attempt() {
            Ok(value) => return Ok(value),
            Err(err)
                if number < GIT_NETWORK_ATTEMPTS
                    && is_transient_network_error(&format!("{err:#}")) =>
            {
                eprintln!(
                    "transient git network failure during {operation}; retrying {}/{} after {}s: {:#}",
                    number + 1,
                    GIT_NETWORK_ATTEMPTS,
                    git_network_retry_backoff().as_secs(),
                    err
                );
                thread::sleep(git_network_retry_backoff());
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!("bounded git retry loop always returns")
}

fn wait_with_timeout(child: Child, context: &str) -> Result<Output> {
    wait_with_timeout_for(child, context, GIT_TIMEOUT)
}

/// Spawn a git (or provider CLI) command unattended, with piped output, in
/// its own process group so a timeout can terminate hooks and remote helpers
/// it started along with it.
fn spawn_git(cmd: &mut Command, context: &str) -> Result<Child> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::runner::prepare_process_group(cmd);
    cmd.spawn().with_context(|| context.to_string())
}

/// Wait at most `PIPE_DRAIN_GRACE` for both streams to reach EOF. A stream a
/// leftover process still holds yields the bytes read so far.
fn collect_pipes(
    stdout: Option<PipeCapture>,
    stderr: Option<PipeCapture>,
    context: &str,
) -> Result<(Vec<u8>, Vec<u8>, bool)> {
    let finished = |pipe: &Option<PipeCapture>| pipe.as_ref().is_none_or(PipeCapture::is_finished);
    crate::runner::wait_until(Instant::now() + crate::runner::PIPE_DRAIN_GRACE, || {
        finished(&stdout) && finished(&stderr)
    });
    let take = |pipe: Option<PipeCapture>, stream: &str| match pipe {
        None => Ok((Vec::new(), true)),
        Some(pipe) => pipe
            .take()
            .with_context(|| format!("reading {context} {stream}")),
    };
    let (stdout, stdout_closed) = take(stdout, "stdout")?;
    let (stderr, stderr_closed) = take(stderr, "stderr")?;
    Ok((stdout, stderr, stdout_closed && stderr_closed))
}

pub(crate) fn wait_with_timeout_for(
    child: Child,
    context: &str,
    timeout: Duration,
) -> Result<Output> {
    wait_with_deadline_inner(child, context, None, Some(timeout))
}

pub(crate) fn wait_with_deadline_for(
    child: Child,
    context: &str,
    deadline: crate::clock::Deadline,
) -> Result<Output> {
    wait_with_deadline_inner(child, context, Some(deadline), None)
}

fn wait_with_deadline_inner(
    mut child: Child,
    context: &str,
    deadline: Option<crate::clock::Deadline>,
    original_timeout: Option<Duration>,
) -> Result<Output> {
    // Read both pipes while the child runs. Waiting for exit before draining
    // deadlocks as soon as git emits more than the OS pipe capacity: git
    // blocks in write(2), cannot exit, and the parent waits until timeout.
    let stdout = child
        .stdout
        .take()
        .map(|pipe: ChildStdout| PipeCapture::spawn(pipe));
    let stderr = child
        .stderr
        .take()
        .map(|pipe: ChildStderr| PipeCapture::spawn(pipe));
    let deadline = deadline.unwrap_or_else(|| {
        crate::clock::Deadline::after(original_timeout.expect("timeout is provided"))
    });
    // Leave the leader unreaped until cleanup so its group id stays ours. An
    // error means it is not provably ours any more (ECHILD: already reaped):
    // return without signalling or waiting; the dropped captures stop
    // retaining output.
    while !crate::runner::exited_without_reaping(&child)
        .with_context(|| format!("{context}: lost track of the process; not cleaned up"))?
    {
        if deadline.reached() {
            // Kill the whole group: a hook or remote helper that inherited
            // the pipes would otherwise keep them open after git dies.
            let _ = crate::runner::kill_process_group(&mut child);
            let _ = child.wait();
            let _ = collect_pipes(stdout, stderr, context);
            if let Some(timeout) = original_timeout {
                anyhow::bail!("{context} timed out after {}s", timeout.as_secs());
            }
            anyhow::bail!("{context} timed out at its deadline");
        }
        thread::sleep(Duration::from_millis(100));
    }

    let collected = collect_pipes(stdout, stderr, context);
    let closed = collected.as_ref().map_or(true, |(_, _, closed)| *closed);
    if !closed {
        // Something git started still holds its output after git exited.
        // Leftovers are not killed on a clean exit (a hook may detach work
        // on purpose), only ones that would otherwise block this caller.
        crate::runner::kill_unreaped_process_group(&child);
    }
    let status: ExitStatus = child.wait()?;
    let (stdout, mut stderr, _) = collected?;
    if !closed {
        stderr.extend_from_slice(
            format!("\nGAH: {context} output was still held open after exit; stopped waiting and terminated its process group.\n")
                .as_bytes(),
        );
    }
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

/// Exclusive, cross-process lock on one repository's shared git state,
/// released on drop.
///
/// Every checkout of a repository shares one common git directory, and
/// parallel loop slots (or separate GAH processes) write to it at the same
/// moment. Git fails instead of waiting on contention there:
/// `git worktree add -b <branch> origin/<target>` exits non-zero when a
/// sibling holds `config.lock` while it records upstream tracking, and a
/// `git fetch` that runs while another worktree is being added reports the
/// half-initialized `worktrees/<name>/HEAD` as a bad object. GAH therefore
/// serializes fetches, worktree creation and local branch deletion on this
/// lock.
struct RepoGitLock(fs::File);

impl Drop for RepoGitLock {
    fn drop(&mut self) {
        FileExt::unlock(&self.0).ok();
    }
}

fn lock_repo_git_state(repo: &Path) -> Result<RepoGitLock> {
    // `.git` is a file in a linked worktree, not a directory. Resolve the
    // shared common Git directory so every checkout of the same repository
    // serializes on one lock and linked-worktree profiles work too.
    let git_common_dir = PathBuf::from(git(
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        repo,
    )?);
    let lock_path = git_common_dir.join("gah-fetch.lock");
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .with_context(|| format!("opening fetch lock {}", lock_path.display()))?;
    lock.lock_exclusive()
        .context("locking shared git repository state")?;
    Ok(RepoGitLock(lock))
}

/// Run `operation` while holding the repository's shared git-state lock.
/// `operation` must not call a function in this module that takes the lock
/// itself (`create`, `fetch_remote_branch_sha`, ...): the lock is not
/// re-entrant and that would deadlock.
pub(crate) fn with_repo_git_lock<T>(
    repo: &Path,
    operation: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let _lock = lock_repo_git_state(repo)?;
    operation()
}

pub(crate) fn fetch_origin(repo: &Path) -> Result<()> {
    let lock = lock_repo_git_state(repo)?;
    fetch_origin_locked(&lock, repo)
}

fn fetch_origin_locked(_lock: &RepoGitLock, repo: &Path) -> Result<()> {
    retry_transient_git_network("fetch", || git(&["fetch", "-q", "origin", "--prune"], repo))
        .map(|_| ())
}

#[derive(Debug, Default, Clone, Copy)]
pub struct DiffStats {
    pub files_changed: u32,
    pub insertions: u32,
    pub deletions: u32,
}

/// Content-sensitive state used to prove that one backend attempt changed its
/// own starting worktree. This is intentionally different from `has_changes`,
/// which answers whether the branch differs from the target branch and is
/// therefore already true before every FixMr attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeStateSnapshot(Vec<u8>);

pub fn state_snapshot(worktree: &Path) -> Result<WorktreeStateSnapshot> {
    let head = git_raw(&["rev-parse", "HEAD"], worktree)?;
    let diff = git_raw(
        &["diff", "--no-ext-diff", "--binary", "HEAD", "--"],
        worktree,
    )?;
    let staged = git_raw(
        &[
            "diff",
            "--cached",
            "--no-ext-diff",
            "--binary",
            "HEAD",
            "--",
        ],
        worktree,
    )?;
    let status = git_raw(
        &["status", "--porcelain", "--untracked-files=all"],
        worktree,
    )?;
    for (name, output) in [
        ("rev-parse HEAD", &head),
        ("diff HEAD", &diff),
        ("diff --cached HEAD", &staged),
        ("status", &status),
    ] {
        if !output.status.success() {
            anyhow::bail!(
                "git {name}: {}",
                crate::redact::redact(&String::from_utf8_lossy(&output.stderr)).trim()
            );
        }
    }

    let mut bytes = head.stdout;
    bytes.extend_from_slice(&diff.stdout);
    bytes.extend_from_slice(&staged.stdout);
    bytes.extend_from_slice(&status.stdout);
    Ok(WorktreeStateSnapshot(bytes))
}

pub fn git(args: &[&str], cwd: &Path) -> Result<String> {
    let bytes = git_stdout(args, cwd)?;
    Ok(crate::redact::redact(&String::from_utf8_lossy(&bytes))
        .trim()
        .to_string())
}

/// Successful, unmodified output for callers parsing Git's data formats.
fn git_stdout(args: &[&str], cwd: &Path) -> Result<Vec<u8>> {
    let out = git_raw(args, cwd)?;
    if !out.status.success() {
        anyhow::bail!(
            "git {}: {}",
            args.join(" "),
            crate::redact::redact(&String::from_utf8_lossy(&out.stderr)).trim()
        );
    }
    Ok(out.stdout)
}

/// Run git and return raw Output. Does NOT error on non-zero exit.
pub fn git_raw(args: &[&str], cwd: &Path) -> Result<std::process::Output> {
    let context = format!("git {}", args.join(" "));
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    let child = spawn_git(&mut cmd, &context)?;
    wait_with_timeout(child, &context)
}

/// A running dispatch and prune both take this nonblocking lock before using a
/// linked checkout. The OS releases it if the owner dies, and Git removes the
/// marker with the checkout's private administrative directory.
pub(crate) fn lock_activity(worktree: &Path, create_marker: bool) -> Result<Option<fs::File>> {
    let git_dir = PathBuf::from(git(&["rev-parse", "--absolute-git-dir"], worktree)?);
    anyhow::ensure!(
        !git_dir.join("locked").try_exists()?,
        "Git worktree is locked"
    );
    let file = match fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(create_marker)
        .truncate(false)
        .open(git_dir.join("parasaur-activity.lock"))
    {
        Ok(file) => file,
        Err(e) if !create_marker && e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    FileExt::try_lock_exclusive(&file).context("checkout is in use or cannot be locked")?;
    Ok(Some(file))
}

pub fn create(
    repo: &Path,
    target_branch: &str,
    new_branch: &str,
    worktree_base: &Path,
) -> Result<PathBuf> {
    // Held until return: the fetch and the worktree add form one critical
    // section against sibling slots (see `RepoGitLock`).
    let lock = lock_repo_git_state(repo)?;
    fetch_origin_locked(&lock, repo)?;

    let origin_ref = format!("origin/{}", target_branch);
    let worktree_path = worktree_base.join(new_branch.replace('/', "-"));
    fs::create_dir_all(worktree_path.parent().unwrap_or(worktree_base))?;

    git(
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            new_branch,
            worktree_path.to_str().unwrap(),
            &origin_ref,
        ],
        repo,
    )
    // One flat message, not a context layer: callers that print only the
    // outermost `{}` (the parallel loop's slot outcome) still show git's
    // stderr.
    .map_err(|err| anyhow::anyhow!("creating worktree from {origin_ref}: {err:#}"))?;

    Ok(worktree_path)
}

pub fn create_existing(
    repo: &Path,
    existing_branch: &str,
    worktree_base: &Path,
) -> Result<PathBuf> {
    let lock = lock_repo_git_state(repo)?;
    fetch_origin_locked(&lock, repo)?;

    let origin_ref = format!("origin/{}", existing_branch);
    let worktree_path = worktree_base.join(existing_branch.replace('/', "-"));
    fs::create_dir_all(worktree_path.parent().unwrap_or(worktree_base))?;

    // Never force-remove an existing path here. Its pathname is not proof
    // that GAH owns it, and even a GAH-created worktree can still belong to a
    // live worker or contain uncommitted recovery data. Lifecycle pruning is
    // the only subsystem allowed to remove retained worktrees.
    if worktree_path.exists() {
        anyhow::bail!(
            "refusing to replace existing worktree path {}; prune or remove it explicitly after verifying it is inactive",
            worktree_path.display()
        );
    }

    // `-B existing_branch` creates/resets a real local branch tracking
    // origin_ref instead of leaving the worktree in detached HEAD.
    // Without this, `git push origin <existing_branch>` from the worktree
    // silently exits 0 while pushing nothing -- there's no local ref by
    // that name to serve as the push source, since detached HEAD isn't
    // one. Confirmed by reproduction: a commit made on a detached-HEAD
    // worktree checkout of `origin/<branch>` never reached the remote
    // branch even though `git push` reported success.
    git(
        &[
            "worktree",
            "add",
            "-q",
            "-B",
            existing_branch,
            worktree_path.to_str().unwrap(),
            &origin_ref,
        ],
        repo,
    )
    .map_err(|err| {
        anyhow::anyhow!("creating worktree from existing branch {origin_ref}: {err:#}")
    })?;

    Ok(worktree_path)
}

/// Result of bringing an existing repair branch up to date with its target.
/// A conflict is a repairable repository state, not a generic preflight
/// failure: the caller may hand the live merge to a bounded repair backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TargetRefreshOutcome {
    AlreadyCurrent,
    Merged,
    Conflicted {
        target_ref: String,
        files: Vec<String>,
        details: String,
    },
}

/// Bring an existing repair branch up to date with the exact target ref
/// fetched immediately before its worktree was created.
///
/// Long-lived draft PRs routinely outlive fixes merged to the target branch.
/// Validating such a branch before incorporating the target can therefore
/// fail on already-fixed infrastructure or flaky tests and repeatedly block
/// the repair before an agent launches. A local merge preserves the PR's
/// history and lets the normal successful publish push the refresh together
/// with the repair. The caller snapshots attempt progress after this step, so
/// this maintenance merge cannot masquerade as agent work.
pub fn refresh_existing_branch_from_target(
    worktree: &Path,
    target_branch: &str,
) -> Result<TargetRefreshOutcome> {
    let target_ref = format!("origin/{target_branch}");
    let ancestor = git_raw(
        &["merge-base", "--is-ancestor", &target_ref, "HEAD"],
        worktree,
    )?;
    if ancestor.status.success() {
        return Ok(TargetRefreshOutcome::AlreadyCurrent);
    }
    if ancestor.status.code() != Some(1) {
        anyhow::bail!(
            "checking whether repair branch contains {target_ref}: {}",
            crate::redact::redact(&String::from_utf8_lossy(&ancestor.stderr)).trim()
        );
    }

    let merge = git_raw(
        &[
            "-c",
            "user.name=GAH",
            "-c",
            "user.email=gah@localhost",
            "merge",
            "--no-edit",
            "--no-stat",
            &target_ref,
        ],
        worktree,
    )?;
    if merge.status.success() {
        return Ok(TargetRefreshOutcome::Merged);
    }

    let merge_error = bounded_git_failure_details(&merge.stdout, &merge.stderr);
    let files = unmerged_files(worktree)?;
    if files.is_empty() {
        let abort = git_raw(&["merge", "--abort"], worktree)?;
        if !abort.status.success() {
            anyhow::bail!(
                "refreshing repair branch from {target_ref} failed without a resolvable conflict: {merge_error}; additionally failed to abort merge: {}",
                crate::redact::redact(&String::from_utf8_lossy(&abort.stderr)).trim()
            );
        }
        anyhow::bail!(
            "refreshing repair branch from {target_ref} failed without unmerged entries: {merge_error}"
        );
    }
    Ok(TargetRefreshOutcome::Conflicted {
        target_ref,
        files,
        details: merge_error,
    })
}

/// Return the unique paths whose index still contains unmerged stages.
pub fn unmerged_files(worktree: &Path) -> Result<Vec<String>> {
    let output = git_raw(&["diff", "--name-only", "--diff-filter=U", "-z"], worktree)?;
    if !output.status.success() {
        anyhow::bail!(
            "listing unmerged files: {}",
            crate::redact::redact(&String::from_utf8_lossy(&output.stderr)).trim()
        );
    }
    let mut files: Vec<String> = output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .collect();
    files.sort();
    files.dedup();
    Ok(files)
}

/// A backend can stage a file while accidentally retaining conflict markers.
/// Check only paths that Git originally reported as conflicted, avoiding a
/// repository-wide heuristic over legitimate fixture text.
pub fn files_with_conflict_markers(worktree: &Path, files: &[String]) -> Result<Vec<String>> {
    let mut marked = Vec::new();
    for file in files {
        let path = worktree.join(file);
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        if text.lines().any(|line| {
            line.starts_with("<<<<<<< ")
                || line.starts_with("||||||| ")
                || line == "======="
                || line.starts_with(">>>>>>> ")
        }) {
            marked.push(file.clone());
        }
    }
    Ok(marked)
}

pub fn merge_in_progress(worktree: &Path) -> Result<bool> {
    let output = git_raw(&["rev-parse", "-q", "--verify", "MERGE_HEAD"], worktree)?;
    if output.status.success() {
        return Ok(true);
    }
    if output.status.code() == Some(1) {
        return Ok(false);
    }
    anyhow::bail!(
        "checking MERGE_HEAD: {}",
        crate::redact::redact(&String::from_utf8_lossy(&output.stderr)).trim()
    )
}

pub fn target_is_ancestor(worktree: &Path, target_branch: &str) -> Result<bool> {
    let target_ref = format!("origin/{target_branch}");
    let output = git_raw(
        &["merge-base", "--is-ancestor", &target_ref, "HEAD"],
        worktree,
    )?;
    if output.status.success() {
        return Ok(true);
    }
    if output.status.code() == Some(1) {
        return Ok(false);
    }
    anyhow::bail!(
        "checking target ancestry for {target_ref}: {}",
        crate::redact::redact(&String::from_utf8_lossy(&output.stderr)).trim()
    )
}

/// Preserve a conflicted index as a bounded, local recovery artifact before
/// removing its worktree. Git cannot commit or stash unmerged entries, so the
/// working and staged binary patches plus a manifest are the durable handoff.
pub fn preserve_conflict_recovery(
    worktree: &Path,
    artifact_dir: &Path,
    target_branch: &str,
) -> Result<PathBuf> {
    std::fs::create_dir_all(artifact_dir)?;
    let files = unmerged_files(worktree)?;
    let head = git(&["rev-parse", "HEAD"], worktree)?;
    let merge_head = git(&["rev-parse", "MERGE_HEAD"], worktree)?;
    let working = git_raw(&["diff", "--binary", "--no-ext-diff"], worktree)?;
    let staged = git_raw(&["diff", "--cached", "--binary", "--no-ext-diff"], worktree)?;
    std::fs::write(artifact_dir.join("working.patch"), working.stdout)?;
    std::fs::write(artifact_dir.join("staged.patch"), staged.stdout)?;
    std::fs::write(
        artifact_dir.join("manifest.txt"),
        format!(
            "target=origin/{target_branch}\nhead={head}\nmerge_head={merge_head}\nunmerged_files={}\n",
            files.join(",")
        ),
    )?;
    Ok(artifact_dir.to_path_buf())
}

fn bounded_git_failure_details(stdout: &[u8], stderr: &[u8]) -> String {
    const MAX_BYTES: usize = 4_000;
    let stdout = String::from_utf8_lossy(stdout);
    let stderr = String::from_utf8_lossy(stderr);
    let combined = match (stderr.trim(), stdout.trim()) {
        ("", "") => "git exited non-zero without diagnostic output".to_string(),
        ("", stdout) => stdout.to_string(),
        (stderr, "") => stderr.to_string(),
        (stderr, stdout) => format!("{stderr}\n{stdout}"),
    };
    let redacted = crate::redact::redact(&combined);
    if redacted.len() <= MAX_BYTES {
        return redacted;
    }
    let mut end = MAX_BYTES;
    while end > 0 && !redacted.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[git diagnostic truncated]", &redacted[..end])
}

/// Describes a worktree currently attached to a branch, as reported by
/// `git worktree list`, if one exists.
pub struct BranchWorktreeAttachment {
    /// Absolute path of the attached worktree.
    pub path: PathBuf,
    /// True when the attached worktree has no uncommitted changes.
    pub clean: bool,
}

/// Returns the worktree (if any) currently attached to `branch`. A branch
/// checked out in a worktree cannot be reused by `git worktree add`; doing so
/// fails with "branch is already used by worktree at '<path>'", which would
/// otherwise terminate a recurring `gah loop`. Detect this before dispatch so
/// the controller can defer the work item instead of stalling on a hard git
/// failure.
///
/// Detection deliberately does not infer ownership from path. Any attachment
/// can be live or dirty and must be deferred until lifecycle cleanup proves it
/// safe to remove.
pub fn branch_attachment(repo: &Path, branch: &str) -> Result<Option<BranchWorktreeAttachment>> {
    let out = git_raw(&["worktree", "list", "--porcelain"], repo)?;
    if !out.status.success() {
        // If we can't enumerate worktrees, err on the side of attempting the
        // dispatch -- better a surfaced transient failure than a silent skip.
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut current_path: Option<PathBuf> = None;
    for line in text.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            current_path = Some(PathBuf::from(p.trim()));
        } else if let Some(b) = line.strip_prefix("branch ") {
            if let Some(path) = &current_path {
                let branch_ref = format!("refs/heads/{}", branch);
                if b.trim() == branch_ref {
                    let clean = path.exists() && matches!(has_uncommitted_changes(path), Ok(false));
                    return Ok(Some(BranchWorktreeAttachment {
                        path: path.clone(),
                        clean,
                    }));
                }
            }
        }
    }
    Ok(None)
}

pub fn has_changes(worktree: &Path, target_branch: &str) -> Result<bool> {
    if has_uncommitted_changes(worktree)? {
        return Ok(true);
    }
    // ponytail: compare against origin/<target> — @{upstream} fails silently on new untracked branches
    let origin_ref = format!("origin/{}", target_branch);
    let diff = git_stdout(&["diff", "HEAD", &origin_ref], worktree)?;
    Ok(!diff.is_empty())
}

/// Some backends (e.g. vibe) commit their own work during the run instead of
/// leaving a dirty working tree for GAH to stage. `has_changes` can be true
/// purely from those already-committed commits sitting ahead of the target
/// branch -- callers must check this separately before staging, or
/// `ensure_staged` fails loudly on a clean tree ("nothing to commit").
pub fn has_uncommitted_changes(worktree: &Path) -> Result<bool> {
    let status = git_stdout(&["status", "--porcelain"], worktree)?;
    Ok(!status.is_empty())
}

pub fn diff_patch(worktree: &Path, target_branch: &str) -> Result<String> {
    let origin_ref = format!("origin/{}", target_branch);
    Ok(String::from_utf8_lossy(&git_stdout(&["diff", &origin_ref, "HEAD"], worktree)?).to_string())
}

pub fn changed_files(worktree: &Path, target_branch: &str) -> Result<Vec<String>> {
    let origin_ref = format!("origin/{}", target_branch);
    let out = git_stdout(&["diff", "--name-only", &origin_ref, "HEAD"], worktree)?;
    let tracked = String::from_utf8_lossy(&out).to_string();
    let mut files: Vec<String> = tracked
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();
    let status = git_stdout(&["status", "--porcelain"], worktree)?;
    for line in String::from_utf8_lossy(&status).lines() {
        if line.is_empty() {
            continue;
        }
        let first = line.as_bytes().first().copied().unwrap_or(b' ');
        let second = line.as_bytes().get(1).copied().unwrap_or(b' ');
        if first != b' ' || second != b' ' {
            files.push(line[3..].trim().to_string());
        }
    }
    Ok(files)
}

/// All paths relevant to job scope, including rename sources and untracked files.
pub fn contract_changed_files(worktree: &Path, target_branch: &str) -> Result<Vec<String>> {
    let origin_ref = format!("origin/{target_branch}");
    // Disabling rename detection exposes both the deleted source and added destination.
    let diff = git_raw(
        &[
            "diff",
            "--name-only",
            "--no-renames",
            "-z",
            &origin_ref,
            "HEAD",
        ],
        worktree,
    )?;
    anyhow::ensure!(
        diff.status.success(),
        "job scope git diff failed: {}",
        String::from_utf8_lossy(&diff.stderr)
    );
    let mut files: Vec<String> = diff
        .stdout
        .split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect();
    let status = git_raw(
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        worktree,
    )?;
    anyhow::ensure!(
        status.status.success(),
        "job scope git status failed: {}",
        String::from_utf8_lossy(&status.stderr)
    );
    let mut records = status.stdout.split(|b| *b == 0).filter(|p| !p.is_empty());
    while let Some(record) = records.next() {
        if record.len() < 4 {
            continue;
        }
        files.push(String::from_utf8_lossy(&record[3..]).into_owned());
        if record[..2].iter().any(|b| *b == b'R' || *b == b'C') {
            if let Some(source) = records.next() {
                files.push(String::from_utf8_lossy(source).into_owned());
            }
        }
    }
    files.sort();
    files.dedup();
    Ok(files)
}

pub fn diff_stats(worktree: &Path, target_branch: &str) -> Result<DiffStats> {
    let origin_ref = format!("origin/{}", target_branch);
    let out = git_stdout(&["diff", "--numstat", &origin_ref, "HEAD"], worktree)?;
    let text = String::from_utf8_lossy(&out);
    let mut stats = DiffStats::default();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(adds) = parts.next() else { continue };
        let Some(dels) = parts.next() else { continue };
        stats.files_changed += 1;
        stats.insertions += adds.parse::<u32>().unwrap_or(0);
        stats.deletions += dels.parse::<u32>().unwrap_or(0);
    }
    Ok(stats)
}

/// Environment variable that carries the PAT to the askpass script.
const ASKPASS_SECRET_ENV: &str = "PARASAUR_ASKPASS_SECRET";

/// Write a private GIT_ASKPASS script for one git invocation. The script
/// holds no secret: it prints `$PARASAUR_ASKPASS_SECRET`, which the caller sets on
/// the git command. The file has a unique name (concurrent controller
/// workers share a pid), is created 0700 with O_EXCL, and is deleted when the
/// returned handle drops.
fn write_askpass() -> Result<tempfile::TempPath> {
    use std::os::unix::fs::PermissionsExt;
    let mut file = tempfile::Builder::new()
        .prefix("gah-askpass-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempfile()
        .context("create askpass script")?;
    file.write_all(format!("#!/bin/sh\nprintf '%s\\n' \"${ASKPASS_SECRET_ENV}\"\n").as_bytes())?;
    file.flush()?;
    Ok(file.into_temp_path())
}

/// Refuse to publish onto the branch work is meant to merge into. A fix run
/// on a PR whose head is `main` (common for fork PRs), or an
/// `--existing-branch main`, would otherwise push agent output straight to
/// the default branch. A refspec (`src:dst`) could name any destination.
/// Returns the plain branch name gah may publish to, or refuses. Symbolic
/// refs (`HEAD`, `@`), tags, refspecs and anything `git check-ref-format`
/// would reject are refused, as is the target branch itself: `git push <url>
/// HEAD` with the target checked out would publish straight onto it.
fn ensure_publishable_branch(branch: &str, target_branch: &str) -> Result<String> {
    let name = branch.strip_prefix("refs/heads/").unwrap_or(branch);
    let target = target_branch
        .strip_prefix("refs/heads/")
        .unwrap_or(target_branch);
    let bad_component = |component: &str| {
        component.is_empty()
            || component.starts_with('.')
            || component.ends_with(".lock")
            || component == "@"
    };
    let malformed = name.is_empty()
        || name == "HEAD"
        || name.starts_with("refs/")
        || name.starts_with('+')
        || name.starts_with('-')
        || name.contains(':')
        || name.contains("..")
        || name.contains("@{")
        || name.ends_with('/')
        || name.split('/').any(bad_component)
        || name
            .chars()
            .any(|c| c.is_control() || " ~^?*[\\".contains(c));
    if malformed {
        anyhow::bail!("refusing to push: {branch:?} is not a plain branch name");
    }
    if name == target {
        anyhow::bail!(
            "refusing to push: {branch:?} is the target branch; gah publishes only to work branches"
        );
    }
    Ok(name.to_string())
}

pub fn stage_all(worktree: &Path) -> Result<()> {
    git(&["add", "-A"], worktree)?;
    Ok(())
}

pub fn ensure_staged(worktree: &Path) -> Result<()> {
    let staged = git_raw(&["diff", "--cached", "--name-only"], worktree)?;
    if staged.stdout.is_empty() {
        anyhow::bail!("nothing to commit after git add -A");
    }
    Ok(())
}

pub fn commit_msg(worktree: &Path, msg: &str) -> Result<()> {
    git(&["commit", "-q", "-m", msg], worktree)?;
    Ok(())
}

/// Make the current changed tree durable before a dispatch discards or
/// replaces it. Backends sometimes commit themselves; otherwise this creates
/// a local WIP commit. The dispatch branch remains the recovery point for a
/// terminal failure, while retry callers may additionally retain `HEAD` on a
/// checkpoint branch before resetting the working branch to its target.
pub fn preserve_wip(worktree: &Path, target_branch: &str, message: &str) -> Result<bool> {
    // Git cannot commit or stash an unmerged index. Conflict-resolution
    // callers preserve a binary recovery artifact before cleanup; returning
    // false here prevents a secondary commit error from hiding the typed
    // conflict outcome.
    if !unmerged_files(worktree)?.is_empty() {
        return Ok(false);
    }
    if !has_changes(worktree, target_branch)? {
        return Ok(false);
    }
    if has_uncommitted_changes(worktree)? {
        stage_all(worktree)?;
        ensure_staged(worktree)?;
        commit_msg(worktree, message)?;
    }
    Ok(true)
}

/// Commit changed work and preserve the resulting HEAD under a dedicated
/// checkpoint branch. The caller decides whether a retry should continue from
/// that HEAD or reset to the target. The checkpoint is local and is removed
/// only after the overall dispatch publishes successfully.
pub fn checkpoint_wip(
    worktree: &Path,
    target_branch: &str,
    checkpoint_branch: &str,
    message: &str,
) -> Result<bool> {
    if !preserve_wip(worktree, target_branch, message)? {
        return Ok(false);
    }
    git(&["branch", "-f", checkpoint_branch, "HEAD"], worktree)?;
    Ok(true)
}

/// Return a retry worktree to the configured target without moving any WIP
/// checkpoint ref created by `checkpoint_wip`.
pub fn reset_to_target(worktree: &Path, target_branch: &str) -> Result<()> {
    let target = format!("origin/{target_branch}");
    git(&["reset", "--hard", &target], worktree)?;
    git(&["clean", "-fd"], worktree)?;
    Ok(())
}

/// Issue #537: a repair retry's clean base is the repair branch's own remote
/// tip, never the profile's default target branch -- resetting a repair to
/// `origin/main` between attempts silently discards the PR being repaired,
/// leaving the next attempt to build fresh work on `main` that then fails to
/// push (non-fast-forward) against the real, diverged remote branch.
///
/// Fetches `origin` and returns the current tip SHA of `origin/<branch>`
/// without moving the worktree. The caller must compare this against the SHA
/// observed when the repair began and refuse to reset (call
/// `reset_to_target`) if it moved -- a concurrent push during the retry loop
/// must fail closed, never be silently discarded by a reset.
pub fn fetch_remote_branch_sha(repo: &Path, worktree: &Path, branch: &str) -> Result<String> {
    fetch_origin(repo)?;
    Ok(git(&["rev-parse", &format!("origin/{branch}")], worktree)?
        .trim()
        .to_string())
}

/// Best-effort removal of local, successful-dispatch-only WIP checkpoint
/// refs. Never use this for terminal failures: those refs are recovery data.
pub fn delete_local_branch(repo: &Path, branch: &str) -> Result<()> {
    // `branch -D` also rewrites the shared config to drop the branch's
    // section, which would race a sibling slot's worktree creation.
    let _lock = lock_repo_git_state(repo)?;
    git(&["branch", "-D", branch], repo)?;
    Ok(())
}

pub fn push_branch(
    worktree: &Path,
    branch: &str,
    target_branch: &str,
    push_url: &str,
    pat: &str,
) -> Result<()> {
    let name = ensure_publishable_branch(branch, target_branch)?;
    // An explicit refspec: `HEAD` or a tag named like the branch can never
    // resolve to a branch the guard above did not see.
    let refspec = format!("refs/heads/{name}:refs/heads/{name}");
    push_branch_with_executable(Path::new("git"), worktree, &refspec, push_url, pat)
}

/// Publish this exact object only to an absent branch. An identical remote
/// ref is an idempotent success, including after a lost push response.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn publish_preserved_commit(
    repo: &Path,
    branch: &str,
    target: &str,
    sha: &str,
    url: &str,
    pat: &str,
) -> Result<()> {
    let name = ensure_publishable_branch(branch, target)?;
    anyhow::ensure!(
        sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid preserved commit"
    );
    let reference = format!("refs/heads/{name}");
    let askpass = write_askpass()?;
    retry_transient_git_network("push", || {
        let mut cmd = push_command(Path::new("git"), repo, url, pat, &askpass);
        cmd.args([
            format!("--force-with-lease={reference}:"),
            format!("{sha}:{reference}"),
        ]);
        let child = spawn_git(&mut cmd, "git push preserved commit")?;
        let out = wait_with_timeout(child, "git push preserved commit")?;
        anyhow::ensure!(
            out.status.success(),
            "Preserved commit push refused: {}",
            crate::redact::redact(&String::from_utf8_lossy(&out.stderr)).trim()
        );
        Ok(())
    })
}

/// `git push -q <push_url>`, authenticating with `token` through `askpass`.
/// Git asks configured credential helpers before askpass, and a helper may
/// refuse a user name it does not hold: glab rejects the `oauth2` in a
/// GitLab push URL. So when the URL names a user and a token is in hand,
/// helpers are off for this one invocation and the token alone answers.
fn push_command(
    executable: &Path,
    worktree: &Path,
    push_url: &str,
    token: &str,
    askpass: &Path,
) -> Command {
    let names_user = push_url
        .split_once("://")
        .and_then(|(_, rest)| rest.split('/').next())
        .is_some_and(|authority| authority.contains('@'));
    let mut cmd = Command::new(executable);
    if names_user && !token.is_empty() {
        cmd.args(["-c", "credential.helper="]);
    }
    cmd.args(["push", "-q", push_url])
        .env("GIT_ASKPASS", askpass)
        .env(ASKPASS_SECRET_ENV, token)
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(worktree);
    cmd
}

/// Whether a push from `repo` to `push_url` would authenticate. A dry run
/// presents the credential to the server and changes nothing there.
pub fn probe_push_access(repo: &Path, push_url: &str, token: &str) -> Result<()> {
    // Hermetic tests have no server to ask. Debug builds only, like the
    // node-pressure fixture; a release build always asks.
    #[cfg(debug_assertions)]
    if std::env::var_os("PARASAUR_TEST_PUSH_ACCEPTED").is_some() {
        return Ok(());
    }
    let askpass = write_askpass()?;
    let mut cmd = push_command(Path::new("git"), repo, push_url, token, &askpass);
    cmd.args(["--dry-run", "HEAD:refs/heads/parasaur-doctor-probe"]);
    let child = spawn_git(&mut cmd, "git push --dry-run")?;
    let out = wait_with_timeout(child, "git push --dry-run")?;
    if !out.status.success() {
        anyhow::bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

fn push_branch_with_executable(
    executable: &Path,
    worktree: &Path,
    branch: &str,
    push_url: &str,
    pat: &str,
) -> Result<()> {
    let askpass = write_askpass()?;
    let result = retry_transient_git_network("push", || {
        let mut cmd = push_command(executable, worktree, push_url, pat, &askpass);
        cmd.arg(branch);
        let child = spawn_git(&mut cmd, "git push")?;
        let out = wait_with_timeout(child, "git push")?;
        if !out.status.success() {
            anyhow::bail!(
                "push failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(())
    });
    drop(askpass);
    result
}

/// Deletes a remote branch (`git push <url> --delete <branch>`), used by
/// `gah prune` to clean up merged/closed PR/MR branches the provider
/// doesn't always auto-delete on its own. `worktree` only needs to be some
/// git working directory to run the command from -- `branch` doesn't need
/// to be checked out anywhere.
pub fn delete_remote_branch(
    worktree: &Path,
    branch: &str,
    push_url: &str,
    pat: &str,
) -> Result<()> {
    delete_remote_branch_with_executable(Path::new("git"), worktree, branch, push_url, pat)
}

fn delete_remote_branch_with_executable(
    executable: &Path,
    worktree: &Path,
    branch: &str,
    push_url: &str,
    pat: &str,
) -> Result<()> {
    let askpass = write_askpass()?;
    let result = retry_transient_git_network("push --delete", || {
        let mut cmd = push_command(executable, worktree, push_url, pat, &askpass);
        cmd.args(["--delete", branch]);
        let child = spawn_git(&mut cmd, "git push --delete")?;
        let out = wait_with_timeout(child, "git push --delete")?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            // Already gone (deleted manually, or by a prior prune run) is
            // not a failure worth surfacing.
            if stderr.contains("remote ref does not exist") {
                return Ok(());
            }
            anyhow::bail!("delete failed: {}", stderr.trim());
        }
        Ok(())
    });
    drop(askpass);
    result
}

pub fn cleanup(worktree: &Path, repo: &Path) {
    let _ = git_raw(
        &["worktree", "remove", "-f", worktree.to_str().unwrap_or("")],
        repo,
    );
    let _ = git_raw(&["worktree", "prune"], repo);
}

#[cfg(test)]
#[path = "worktree/tests.rs"]
mod tests;
