use anyhow::{bail, Context, Result};
use clap::{Args as ClapArgs, Subcommand};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(ClapArgs, Debug)]
pub struct Args {
    #[command(subcommand)]
    pub command: WorkspaceCommand,
}

#[derive(Subcommand, Debug)]
pub enum WorkspaceCommand {
    /// List chat workspaces across profiles (or for one profile).
    List {
        #[arg(long)]
        profile: Option<String>,
        #[arg(long, default_value_t = false)]
        json: bool,
        #[arg(long, name = "state-dir")]
        state_dir: Option<PathBuf>,
    },
    /// Show workspace status (branch, dirty count, outcome) — mirrors `orca status --json`.
    Status {
        #[arg(long)]
        profile: Option<String>,
        #[arg(long, default_value_t = false)]
        json: bool,
        #[arg(long, name = "state-dir")]
        state_dir: Option<PathBuf>,
    },
    /// Create a new worktree chat workspace via the local Parasaur server.
    Create {
        #[arg(long)]
        profile: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        base: Option<String>,
        #[arg(long)]
        backend: Option<String>,
        #[arg(long, default_value = "http://127.0.0.1:3773")]
        server: String,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Archive an existing chat workspace via the local Parasaur server.
    Archive {
        #[arg(long)]
        profile: String,
        #[arg(long)]
        session: String,
        #[arg(long, default_value = "http://127.0.0.1:3773")]
        server: String,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredWorkspaceSession {
    pub id: String,
    pub profile: String,
    #[serde(default)]
    pub title: Option<String>,
    pub branch: String,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub backend: String,
    #[serde(default)]
    pub outcome: String,
    #[serde(default)]
    pub last_active_at: u64,
}

#[derive(Debug, Deserialize)]
struct SessionIndex {
    sessions: Vec<StoredWorkspaceSession>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStatusEntry {
    pub id: String,
    pub profile: String,
    pub title: Option<String>,
    pub branch: String,
    pub worktree_path: Option<String>,
    pub backend: String,
    pub outcome: String,
    pub dirty_files: Option<usize>,
    pub last_active_at: u64,
}

pub fn default_chat_state_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("PARASAUR_CHAT_STATE_DIR") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Ok(xdg) = std::env::var("XDG_STATE_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("gah").join("chat");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home)
                .join(".local")
                .join("state")
                .join("gah")
                .join("chat");
        }
    }
    PathBuf::from("config").join("chat")
}

pub fn load_workspace_sessions(
    state_dir: &Path,
    profile_filter: Option<&str>,
) -> Result<Vec<StoredWorkspaceSession>> {
    let mut out = Vec::new();
    if !state_dir.exists() {
        return Ok(out);
    }
    let entries = std::fs::read_dir(state_dir)
        .with_context(|| format!("reading workspace state dir {}", state_dir.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with("project-") {
            continue;
        }
        let index_path = entry.path().join("sessions.json");
        if !index_path.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&index_path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<SessionIndex>(&raw) else {
            continue;
        };
        for session in parsed.sessions {
            if let Some(filter) = profile_filter {
                if session.profile != filter {
                    continue;
                }
            }
            out.push(session);
        }
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.last_active_at));
    Ok(out)
}

fn count_dirty_files(worktree_path: &str) -> Option<usize> {
    let path = Path::new(worktree_path);
    if !path.is_dir() {
        return None;
    }
    let output = Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(path)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Some(stdout.lines().filter(|l| !l.trim().is_empty()).count())
}

pub fn collect_workspace_status(
    state_dir: &Path,
    profile_filter: Option<&str>,
    include_dirty: bool,
) -> Result<Vec<WorkspaceStatusEntry>> {
    let sessions = load_workspace_sessions(state_dir, profile_filter)?;
    Ok(sessions
        .into_iter()
        .map(|s| {
            let dirty_files = if include_dirty && s.outcome == "live" {
                s.worktree_path.as_deref().and_then(count_dirty_files)
            } else {
                None
            };
            WorkspaceStatusEntry {
                id: s.id,
                profile: s.profile,
                title: s.title,
                branch: s.branch,
                worktree_path: s.worktree_path,
                backend: s.backend,
                outcome: if s.outcome.is_empty() {
                    "live".to_string()
                } else {
                    s.outcome
                },
                dirty_files,
                last_active_at: s.last_active_at,
            }
        })
        .collect())
}

fn post_local_server(
    server: &str,
    path: &str,
    payload: &serde_json::Value,
) -> Result<serde_json::Value> {
    let url = format!("{}{}", server.trim_end_matches('/'), path);
    let mut cmd = Command::new("curl");
    cmd.args([
        "-sS",
        "-f",
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json",
    ]);
    if let Ok(token) = std::env::var("COORDINATOR_TOKEN") {
        if !token.trim().is_empty() {
            cmd.args(["-H", &format!("Authorization: Bearer {}", token.trim())]);
        }
    }
    cmd.args(["-d", &payload.to_string(), &url]);
    let output = cmd
        .output()
        .context("invoking curl to reach Parasaur server")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Parasaur server request failed ({url}): {}", stderr.trim());
    }
    let parsed: serde_json::Value =
        serde_json::from_slice(&output.stdout).context("parsing Parasaur server JSON response")?;
    Ok(parsed)
}

pub fn run(args: Args) -> Result<()> {
    match args.command {
        WorkspaceCommand::List {
            profile,
            json,
            state_dir,
        } => {
            let dir = state_dir.unwrap_or_else(default_chat_state_dir);
            let rows = collect_workspace_status(&dir, profile.as_deref(), false)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rows)?);
            } else if rows.is_empty() {
                println!("No chat workspaces found.");
            } else {
                for row in rows {
                    println!(
                        "{}\t{}\t{}\t{}\t{}",
                        row.profile,
                        row.id,
                        row.outcome,
                        row.branch,
                        row.title.unwrap_or_else(|| "(untitled)".to_string())
                    );
                }
            }
        }
        WorkspaceCommand::Status {
            profile,
            json,
            state_dir,
        } => {
            let dir = state_dir.unwrap_or_else(default_chat_state_dir);
            let rows = collect_workspace_status(&dir, profile.as_deref(), true)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rows)?);
            } else if rows.is_empty() {
                println!("No chat workspaces found.");
            } else {
                for row in rows {
                    let dirty = match row.dirty_files {
                        Some(0) => "clean".to_string(),
                        Some(n) => format!("{n} dirty"),
                        None => "-".to_string(),
                    };
                    println!(
                        "{}\t{}\t{}\t{}\t{}",
                        row.profile, row.id, row.outcome, dirty, row.branch
                    );
                }
            }
        }
        WorkspaceCommand::Create {
            profile,
            title,
            base,
            backend,
            server,
            json,
        } => {
            let mut body = serde_json::json!({ "profile": profile });
            if let Some(t) = title {
                body["title"] = serde_json::Value::String(t);
            }
            if let Some(b) = base {
                body["baseBranch"] = serde_json::Value::String(b);
            }
            if let Some(be) = backend {
                body["backend"] = serde_json::Value::String(be);
            }
            let created = post_local_server(&server, "/api/manager-chat/sessions", &body)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&created)?);
            } else {
                println!(
                    "Created workspace {} on branch {}",
                    created["id"].as_str().unwrap_or("?"),
                    created["branch"].as_str().unwrap_or("?")
                );
            }
        }
        WorkspaceCommand::Archive {
            profile,
            session,
            server,
            json,
        } => {
            let body = serde_json::json!({ "profile": profile, "sessionId": session });
            let archived = post_local_server(&server, "/api/manager-chat/sessions/archive", &body)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&archived)?);
            } else {
                println!(
                    "Archived workspace {}",
                    archived["id"].as_str().unwrap_or(&session)
                );
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_and_sorts_workspace_sessions_by_activity() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("project-demo");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(
            proj.join("sessions.json"),
            r#"{"sessions":[
                {"id":"s1","profile":"demo","title":"Older","branch":"gah/chat/1","worktreePath":null,"backend":"codex","outcome":"live","lastActiveAt":100},
                {"id":"s2","profile":"demo","title":"Newer","branch":"gah/chat/2","worktreePath":null,"backend":"claude","outcome":"archived","lastActiveAt":200}
            ]}"#,
        )
        .unwrap();

        let all = collect_workspace_status(dir.path(), None, false).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, "s2");
        assert_eq!(all[1].id, "s1");

        let filtered = collect_workspace_status(dir.path(), Some("other"), false).unwrap();
        assert!(filtered.is_empty());
    }
}
