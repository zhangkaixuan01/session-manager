use super::scan::scan_file;
use super::{mtime, UUID_RE};
use crate::model::Provider;
use crate::storage::{self, Roots};
use chrono::Duration as ChronoDuration;
use chrono::{Local, Utc};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// One OS process table shared by the Claude / Codex / Gemini live scans. The three list
/// queries poll on their own timers and coincide at startup and every 30 s; without sharing,
/// each walks the whole process table separately.
static PROC_SNAPSHOT: LazyLock<Mutex<(Option<Instant>, sysinfo::System)>> =
    LazyLock::new(|| Mutex::new((None, sysinfo::System::new())));
const PROC_SNAPSHOT_TTL: Duration = Duration::from_secs(2);

/// Force the next live scan to re-read the process table (used before destructive actions).
pub fn invalidate_process_snapshot() {
    if let Ok(mut guard) = PROC_SNAPSHOT.lock() {
        guard.0 = None;
    }
}

fn with_process_snapshot<T>(f: impl FnOnce(&mut sysinfo::System) -> T) -> T {
    let mut guard = PROC_SNAPSHOT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (refreshed_at, system) = &mut *guard;
    if refreshed_at.is_none_or(|t| t.elapsed() >= PROC_SNAPSHOT_TTL) {
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::All,
            true,
            sysinfo::ProcessRefreshKind::nothing(),
        );
        *refreshed_at = Some(Instant::now());
    }
    f(system)
}

/// Candidate PIDs whose lowercased name contains any of `needles`, with argv (fetched once per
/// process) and a fresh cwd. Returns `(name_lower, argv_joined, cwd)` per process.
fn scan_candidate_processes(needles: &[&str]) -> Vec<(String, String, Option<String>)> {
    with_process_snapshot(|system| {
        let pids: Vec<sysinfo::Pid> = system
            .processes()
            .iter()
            .filter_map(|(pid, p)| {
                let name = p.name().to_string_lossy().to_ascii_lowercase();
                needles.iter().any(|n| name.contains(n)).then_some(*pid)
            })
            .collect();
        if pids.is_empty() {
            return Vec::new();
        }
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&pids),
            false,
            sysinfo::ProcessRefreshKind::nothing()
                .with_cmd(sysinfo::UpdateKind::OnlyIfNotSet)
                .with_cwd(sysinfo::UpdateKind::Always),
        );
        pids.iter()
            .filter_map(|pid| system.process(*pid))
            .map(|p| {
                let name = p.name().to_string_lossy().to_ascii_lowercase();
                let cmd = p
                    .cmd()
                    .iter()
                    .map(|s| s.to_string_lossy())
                    .collect::<Vec<_>>()
                    .join(" ");
                let cwd = p.cwd().map(|c| c.to_string_lossy().into_owned());
                (name, cmd, cwd)
            })
            .collect()
    })
}

pub fn live_by_pid_with_system(roots: &Roots, system: &sysinfo::System) -> HashMap<u32, String> {
    let mut result = HashMap::new();
    for p in storage::files(&roots.claude.join("sessions")) {
        let Ok(data) = fs::read_to_string(p) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        if let (Some(id), Some(pid)) = (v["sessionId"].as_str(), v["pid"].as_u64()) {
            let pid_u32 = pid as u32;
            if system.process(sysinfo::Pid::from_u32(pid_u32)).is_some() {
                result.insert(pid_u32, id.into());
            }
        }
    }
    result
}

pub fn live_by_pid(roots: &Roots) -> HashMap<u32, String> {
    with_process_snapshot(|system| live_by_pid_with_system(roots, system))
}

pub fn live(roots: &Roots) -> HashSet<String> {
    live_by_pid(roots).into_values().collect()
}

/// Collect Codex session files from today and yesterday (covering local & UTC midnight crossover)
/// so live process detection and session auto-binding avoid walking thousands of archival files.
pub fn recent_codex_files(roots: &Roots) -> Vec<PathBuf> {
    let sessions_root = roots.codex.join("sessions");
    let now_local = Local::now();
    let now_utc = Utc::now();
    let mut day_dirs = Vec::new();
    for dt_str in [
        now_local.format("%Y/%m/%d").to_string(),
        (now_local - ChronoDuration::days(1))
            .format("%Y/%m/%d")
            .to_string(),
        now_utc.format("%Y/%m/%d").to_string(),
        (now_utc - ChronoDuration::days(1))
            .format("%Y/%m/%d")
            .to_string(),
    ] {
        let candidate = sessions_root.join(dt_str);
        if candidate.is_dir() && !day_dirs.contains(&candidate) {
            day_dirs.push(candidate);
        }
    }
    if day_dirs.is_empty() {
        return storage::files(&sessions_root);
    }
    day_dirs
        .into_iter()
        .flat_map(|d| storage::files(&d))
        .collect()
}

/// Recheck the actual target independently of the short recency window used by the list.
pub fn ambiguous_use(roots: &Roots, provider: Provider, path: &Path) -> bool {
    let name = match provider {
        Provider::Codex => "codex",
        Provider::Gemini => "gemini",
        Provider::Claude => "claude",
    };
    let candidates = scan_candidate_processes(&[name, "node", "bun"]);
    let possible: Vec<_> = candidates
        .into_iter()
        .filter(|(exe, cmd, _)| {
            let lower = cmd.to_ascii_lowercase();
            let cli = if provider == Provider::Gemini {
                is_gemini_cli_process(exe, &lower)
            } else {
                exe.contains(name) || lower.contains(name)
            };
            cli && !UUID_RE.is_match(cmd)
        })
        .collect();
    if possible.is_empty() {
        return false;
    }
    let project = if provider == Provider::Gemini {
        crate::gemini::read_header_meta(path)
            .ok()
            .flatten()
            .and_then(|m| {
                crate::gemini::ProjectResolver::load(roots).resolve_for_file(
                    path,
                    m.cwd.as_deref(),
                    m.project_hash.as_deref(),
                )
            })
    } else {
        scan_file(path, provider)
            .ok()
            .flatten()
            .and_then(|s| s.project_dir)
    };
    possible
        .iter()
        .any(|(_, _, cwd)| match (project.as_deref(), cwd.as_deref()) {
            (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() => {
                storage::normalize_dir_key(a) == storage::normalize_dir_key(b)
            }
            _ => true,
        })
}

pub fn live_codex(roots: &Roots) -> HashSet<String> {
    let (mut confirmed, inferred) = codex_activity(roots);
    confirmed.extend(inferred);
    confirmed
}

// Keep directory/time matches for conservative deletion checks, never as proof
// that a particular historical session is currently running.
pub(super) fn codex_activity(roots: &Roots) -> (HashSet<String>, HashSet<String>) {
    codex_activity_from(roots, &scan_candidate_processes(&["codex", "node", "bun"]))
}

fn codex_activity_from(
    roots: &Roots,
    candidates: &[(String, String, Option<String>)],
) -> (HashSet<String>, HashSet<String>) {
    let mut confirmed = HashSet::new();
    let mut inferred = HashSet::new();
    let mut unflagged_codex_cwds: HashSet<String> = HashSet::new();
    let mut has_any_unflagged_codex = false;

    for (name, cmd_joined, cwd) in candidates {
        if name.contains("codex") || cmd_joined.to_ascii_lowercase().contains("codex") {
            let mut found_uuid = false;
            for m in UUID_RE.find_iter(cmd_joined) {
                confirmed.insert(m.as_str().to_lowercase());
                found_uuid = true;
            }
            if !found_uuid {
                has_any_unflagged_codex = true;
                if let Some(cwd) = cwd {
                    let key = storage::normalize_dir_key(cwd);
                    if !key.is_empty() {
                        unflagged_codex_cwds.insert(key);
                    }
                }
            }
        }
    }

    // Fallback for newly launched no-arg `codex` processes (which carry no UUID in argv):
    // match the freshest recently-modified rollout file in each active codex process's cwd.
    if has_any_unflagged_codex {
        let now_ms = Utc::now().timestamp_millis();
        let mut newest_by_cwd: HashMap<String, (i64, String)> = HashMap::new();
        let mut newest_very_recent: Option<(i64, String)> = None;

        for p in recent_codex_files(roots) {
            let Some(mod_ms) = mtime(&p) else {
                continue;
            };
            if now_ms.saturating_sub(mod_ms) > 5 * 60 * 1000 {
                continue;
            }
            let Ok(head) = storage::head(&p, 10) else {
                continue;
            };
            for v in &head {
                if v["type"] == "session_meta" {
                    let payload = &v["payload"];
                    if payload["source"].get("subagent").is_some() {
                        break;
                    }
                    let Some(sid) = payload["id"]
                        .as_str()
                        .or_else(|| payload["session_id"].as_str())
                    else {
                        break;
                    };
                    let sid_lower = sid.to_lowercase();
                    if confirmed.contains(&sid_lower) {
                        break;
                    }
                    let file_cwd_key =
                        storage::normalize_dir_key(payload["cwd"].as_str().unwrap_or_default());
                    if !file_cwd_key.is_empty() && unflagged_codex_cwds.contains(&file_cwd_key) {
                        if newest_by_cwd
                            .get(&file_cwd_key)
                            .is_none_or(|(prev_ts, _)| mod_ms > *prev_ts)
                        {
                            newest_by_cwd.insert(file_cwd_key, (mod_ms, sid_lower.clone()));
                        }
                    } else if unflagged_codex_cwds.is_empty()
                        && now_ms.saturating_sub(mod_ms) <= 45_000
                        && newest_very_recent
                            .as_ref()
                            .is_none_or(|(prev_ts, _)| mod_ms > *prev_ts)
                    {
                        newest_very_recent = Some((mod_ms, sid_lower));
                    }
                    break;
                }
            }
        }
        for (_, sid) in newest_by_cwd.into_values() {
            inferred.insert(sid);
        }
        if let Some((_, sid)) = newest_very_recent {
            inferred.insert(sid);
        }
    }

    (confirmed, inferred)
}

fn is_gemini_cli_process(name_lower: &str, cmd_lower: &str) -> bool {
    if matches!(name_lower, "gemini" | "gemini.exe" | "gemini.cmd") {
        return !cmd_lower.contains("gemini-api");
    }
    (cmd_lower.contains("@google/gemini-cli")
        || cmd_lower.contains("@google\\gemini-cli")
        || cmd_lower.contains("gemini-cli/bundle")
        || cmd_lower.contains("gemini-cli\\bundle")
        || cmd_lower.contains("/bin/gemini")
        || cmd_lower.contains("\\npm\\node_modules\\@google\\gemini-cli"))
        && !cmd_lower.contains("gemini-api")
}

pub fn live_gemini(roots: &Roots) -> HashSet<String> {
    let (mut confirmed, inferred) = gemini_activity(roots);
    confirmed.extend(inferred);
    confirmed
}

// Keep directory/time matches for conservative deletion checks, never as proof
// that a particular historical session is currently running.
pub(super) fn gemini_activity(roots: &Roots) -> (HashSet<String>, HashSet<String>) {
    gemini_activity_from(roots, &scan_candidate_processes(&["gemini", "node", "bun"]))
}

fn gemini_activity_from(
    roots: &Roots,
    candidates: &[(String, String, Option<String>)],
) -> (HashSet<String>, HashSet<String>) {
    let mut confirmed = HashSet::new();
    let mut inferred = HashSet::new();
    let mut unflagged_cwds: HashSet<String> = HashSet::new();
    let mut has_unflagged = false;

    for (name, cmd_joined, cwd) in candidates {
        let cmd_lower = cmd_joined.to_ascii_lowercase();
        if is_gemini_cli_process(name, &cmd_lower) {
            let mut found_uuid = false;
            for m in UUID_RE.find_iter(cmd_joined) {
                confirmed.insert(m.as_str().to_lowercase());
                found_uuid = true;
            }
            if !found_uuid {
                has_unflagged = true;
                if let Some(cwd) = cwd {
                    let key = storage::normalize_dir_key(cwd);
                    if !key.is_empty() {
                        unflagged_cwds.insert(key);
                    }
                }
            }
        }
    }

    if has_unflagged {
        let now_ms = Utc::now().timestamp_millis();
        let mut resolver = crate::gemini::ProjectResolver::load(roots);
        let mut newest_by_cwd: HashMap<String, (i64, String)> = HashMap::new();
        let mut newest_very_recent: Option<(i64, String)> = None;

        for p in crate::gemini::chat_files(&roots.gemini.join("tmp")) {
            let Some(mod_ms) = mtime(&p) else {
                continue;
            };
            if now_ms.saturating_sub(mod_ms) > 5 * 60 * 1000 {
                continue;
            }
            let Ok(Some(conv)) = crate::gemini::read_header_meta(&p) else {
                continue;
            };
            let sid_lower = conv.session_id.to_lowercase();
            if confirmed.contains(&sid_lower) {
                continue;
            }
            let resolved_dir =
                resolver.resolve_for_file(&p, conv.cwd.as_deref(), conv.project_hash.as_deref());
            let file_cwd_key =
                storage::normalize_dir_key(resolved_dir.as_deref().unwrap_or_default());
            if !file_cwd_key.is_empty() && unflagged_cwds.contains(&file_cwd_key) {
                if newest_by_cwd
                    .get(&file_cwd_key)
                    .is_none_or(|(prev_ts, _)| mod_ms > *prev_ts)
                {
                    newest_by_cwd.insert(file_cwd_key, (mod_ms, sid_lower));
                }
            } else if unflagged_cwds.is_empty()
                && now_ms.saturating_sub(mod_ms) <= 45_000
                && newest_very_recent
                    .as_ref()
                    .is_none_or(|(prev_ts, _)| mod_ms > *prev_ts)
            {
                newest_very_recent = Some((mod_ms, sid_lower));
            }
        }
        for (_, sid) in newest_by_cwd.into_values() {
            inferred.insert(sid);
        }
        if let Some((_, sid)) = newest_very_recent {
            inferred.insert(sid);
        }
    }

    (confirmed, inferred)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_directory_process_without_uuid_is_only_a_hint_for_codex_and_gemini() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = Roots {
            claude: tmp.path().join("claude"),
            codex: tmp.path().join("codex"),
            gemini: tmp.path().join("gemini"),
            sqlite_home: None,
        };
        let cwd = crate::gemini::restore_display_dir(tmp.path().to_str().unwrap());
        let recent = "11111111-1234-4321-8000-0123456789ab";
        let resumed = "22222222-1234-4321-8000-0123456789ab";
        storage::write_new(
            &roots.codex.join("sessions/rollout.jsonl"),
            &[serde_json::json!({"type":"session_meta","payload":{"id":recent,"cwd":cwd}})],
        )
        .unwrap();
        storage::write_new(
            &roots.gemini.join("tmp/demo/chats/session-demo.jsonl"),
            &[serde_json::json!({"sessionId":recent,"directories":[cwd]})],
        )
        .unwrap();

        for cli in ["codex", "gemini"] {
            let processes = [
                (cli.into(), cli.into(), Some(cwd.clone())),
                (
                    cli.into(),
                    format!("{cli} --resume {resumed}"),
                    Some(cwd.clone()),
                ),
            ];
            let (confirmed, inferred) = if cli == "codex" {
                codex_activity_from(&roots, &processes)
            } else {
                gemini_activity_from(&roots, &processes)
            };
            assert_eq!(confirmed, HashSet::from([resumed.to_owned()]), "{cli}");
            assert_eq!(inferred, HashSet::from([recent.to_owned()]), "{cli}");
        }
    }
}
