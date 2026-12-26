use super::{DetectedSession, PtyInspectResult, PtyManager};
use crate::model::{Provider, Result};
use crate::sessions;
use crate::storage::{self, Roots};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub(super) fn is_ignored_helper_process(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "conhost" | "conhost.exe" | "openconsole" | "openconsole.exe"
    )
}

/// Claude 会话文件固定位于 `projects/<编码后的目录>/<sid>.jsonl`：只逐个探测项目目录，
/// 避免每 3 秒递归遍历整个 projects 树（含子代理 / 工具结果等大量文件）。
fn find_claude_session_file(projects: &Path, sid: &str) -> Option<PathBuf> {
    let target_name = format!("{sid}.jsonl");
    fs::read_dir(projects)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path().join(&target_name))
        .find(|candidate| candidate.is_file())
}

pub(super) fn collect_descendants(root_pid: u32, system: &sysinfo::System) -> Vec<(u32, String)> {
    let mut children_by_parent: HashMap<u32, Vec<(u32, String)>> = HashMap::new();
    for (pid, proc_info) in system.processes() {
        if let Some(parent) = proc_info.parent() {
            let name = proc_info.name().to_string_lossy().into_owned();
            children_by_parent
                .entry(parent.as_u32())
                .or_default()
                .push((pid.as_u32(), name));
        }
    }
    let mut queue = vec![root_pid];
    let mut visited = HashSet::new();
    visited.insert(root_pid);
    let mut out = Vec::new();
    while let Some(curr) = queue.pop() {
        if let Some(list) = children_by_parent.get(&curr) {
            for (child_pid, name) in list {
                if visited.insert(*child_pid) {
                    out.push((*child_pid, name.clone()));
                    queue.push(*child_pid);
                }
            }
        }
    }
    out
}

impl PtyManager {
    pub fn inspect(&self, pane_id: &str) -> Result<PtyInspectResult> {
        if self
            .pending
            .lock()
            .map_err(|_| "终端启动锁异常")?
            .contains_key(pane_id)
        {
            return Err("终端仍在启动".into());
        }
        let pid = {
            let map = self.entries.lock().map_err(|_| "终端状态锁异常")?;
            if map
                .get(pane_id)
                .is_some_and(|e| matches!(e.io, super::Endpoint::Agent(_)))
            {
                return Ok(PtyInspectResult {
                    alive: true,
                    has_running_children: true,
                    child_names: vec!["AI".into()],
                });
            }
            map.get(pane_id)
                .map(|e| e.pid.ok_or("无法确认进程"))
                .transpose()?
        };
        let Some(root_pid) = pid else {
            return Ok(PtyInspectResult {
                alive: false,
                has_running_children: false,
                child_names: Vec::new(),
            });
        };
        let system = sysinfo::System::new_with_specifics(
            sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
        );
        let alive = system.process(sysinfo::Pid::from_u32(root_pid)).is_some();
        if !alive {
            return Err("无法确认终端进程状态".into());
        }
        let descendants = collect_descendants(root_pid, &system);
        let mut child_names = Vec::new();
        for (_, name) in descendants {
            if !is_ignored_helper_process(&name.to_lowercase()) && !child_names.contains(&name) {
                child_names.push(name);
            }
        }
        Ok(PtyInspectResult {
            alive: true,
            has_running_children: !child_names.is_empty(),
            child_names,
        })
    }

    pub fn has_any_busy(&self) -> Result<bool> {
        if !self
            .pending
            .lock()
            .map_err(|_| "终端启动锁异常")?
            .is_empty()
        {
            return Err("终端仍在启动".into());
        }
        let entries = self.entries.lock().map_err(|_| "终端状态锁异常")?;
        if entries
            .values()
            .any(|e| matches!(e.io, super::Endpoint::Agent(_)))
        {
            return Ok(true);
        }
        let pids = entries
            .values()
            .map(|e| e.pid.ok_or("无法确认进程"))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(entries);
        if pids.is_empty() {
            return Ok(false);
        }
        let system = sysinfo::System::new_with_specifics(
            sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
        );
        if pids
            .iter()
            .any(|pid| system.process(sysinfo::Pid::from_u32(*pid)).is_none())
        {
            return Err("无法确认终端进程状态".into());
        }
        Ok(pids.into_iter().any(|root_pid| {
            collect_descendants(root_pid, &system)
                .into_iter()
                .any(|(_, name)| !is_ignored_helper_process(&name.to_lowercase()))
        }))
    }

    pub fn detect_session(
        &self,
        pane_id: &str,
        roots: &Roots,
        claimed_ids: &[String],
    ) -> Option<DetectedSession> {
        // Protocol panes expose an exact id, even with concurrent sessions
        // in the same directory. Never fall back to a timestamp guess.
        let exact = {
            let entries = self.entries.lock().ok()?;
            let e = entries.get(pane_id)?;
            if matches!(e.io, super::Endpoint::Agent(_)) {
                Some(super::agent::identity(e)?)
            } else {
                None
            }
        };
        if let Some((provider, id)) = exact {
            return super::agent::binding(provider, id, roots);
        }
        let (root_pid, mut pane_cwd, spawned_at_ms, generation) = {
            let map = self.entries.lock().ok()?;
            let entry = map.get(pane_id)?;
            (
                entry.pid?,
                entry.cwd.clone(),
                entry.spawned_at_ms,
                entry.generation,
            )
        };
        // Lightweight tree snapshot (no global PEB cwd queries across unrelated OS processes),
        // then refresh cwd ONLY for root_pid and reuse `&system` for Claude PID lookup.
        let mut system = sysinfo::System::new_with_specifics(
            sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
        );
        let target_pid = sysinfo::Pid::from_u32(root_pid);
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&[target_pid]),
            false,
            sysinfo::ProcessRefreshKind::nothing().with_cwd(sysinfo::UpdateKind::Always),
        );
        if let Some(live_dir) = system
            .process(target_pid)
            .and_then(|p| p.cwd())
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|s| !s.trim().is_empty())
        {
            pane_cwd = live_dir.clone();
            if let Ok(mut map) = self.entries.lock() {
                if let Some(entry) = map.get_mut(pane_id).filter(|e| e.generation == generation) {
                    entry.cwd = live_dir;
                }
            }
        }
        let descendants = collect_descendants(root_pid, &system);
        if descendants.is_empty() {
            return None;
        }
        let claimed: HashSet<String> = claimed_ids.iter().map(|s| s.to_lowercase()).collect();

        // 1. Exact PID-tree match for Claude Code via ~/.claude/sessions/*.json (reusing &system)
        let claude_live = sessions::live_by_pid_with_system(roots, &system);
        for (child_pid, _) in &descendants {
            if let Some(sid) = claude_live.get(child_pid) {
                if claimed.contains(&format!("claude:{}", sid.to_lowercase())) {
                    continue;
                }
                let found_file = find_claude_session_file(&roots.claude.join("projects"), sid);
                if let Some(path) = found_file {
                    let saved_title =
                        sessions::resolve_saved_title(roots, Provider::Claude, sid, &path);
                    return Some(DetectedSession {
                        provider_id: Provider::Claude,
                        session_id: sid.clone(),
                        source_path: path.to_string_lossy().into_owned(),
                        title: saved_title,
                    });
                }
            }
        }

        // Refresh cmdline ONLY for this pane's own descendant PIDs (typically 1-2 processes)
        let desc_pids: Vec<sysinfo::Pid> = descendants
            .iter()
            .map(|(pid, _)| sysinfo::Pid::from_u32(*pid))
            .collect();
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&desc_pids),
            false,
            sysinfo::ProcessRefreshKind::nothing().with_cmd(sysinfo::UpdateKind::Always),
        );

        let mut explicit_gemini = false;
        let mut explicit_codex = false;
        let mut generic_node = false;
        for (child_pid, name) in &descendants {
            let lower = name.to_lowercase();
            let cmd_lower = system
                .process(sysinfo::Pid::from_u32(*child_pid))
                .map(|p| {
                    p.cmd()
                        .iter()
                        .map(|s| s.to_string_lossy())
                        .collect::<Vec<_>>()
                        .join(" ")
                        .to_ascii_lowercase()
                })
                .unwrap_or_default();
            if (lower.contains("gemini")
                || cmd_lower.contains("@google/gemini-cli")
                || cmd_lower.contains("@google\\gemini-cli")
                || cmd_lower.contains("gemini-cli"))
                && !cmd_lower.contains("gemini-api")
            {
                explicit_gemini = true;
            } else if lower.contains("codex") || cmd_lower.contains("codex") {
                explicit_codex = true;
            } else if lower.contains("node") || lower.contains("bun") {
                generic_node = true;
            }
        }

        let pane_cwd_key = storage::normalize_dir_key(&pane_cwd);
        // A newly launched CLI in a long-lived shell must not inherit a previous run's files.
        let child_start = desc_pids
            .iter()
            .filter_map(|pid| system.process(*pid))
            .filter_map(|p| {
                let name = p.name().to_string_lossy().to_ascii_lowercase();
                (name.contains("codex")
                    || name.contains("gemini")
                    || name.contains("node")
                    || name.contains("bun"))
                .then_some(p.start_time() as i64 * 1000)
            })
            .min()
            .unwrap_or_default();
        let min_time_ms = spawned_at_ms.max(child_start) - 3_000;

        // 2. Gemini CLI match when a gemini/node child process created a fresh session in this pane's cwd
        if explicit_gemini || (!explicit_codex && generic_node) {
            let mut resolver = crate::gemini::ProjectResolver::load(roots);
            let mut gemini_cwd_candidates: Vec<(i64, String, PathBuf)> = Vec::new();

            for p in crate::gemini::chat_files(&roots.gemini.join("tmp")) {
                let Ok(meta) = fs::metadata(&p) else {
                    continue;
                };
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                if modified_ms < min_time_ms {
                    continue;
                }
                let Ok(Some(conv)) = crate::gemini::read_header_meta(&p) else {
                    continue;
                };
                if claimed.contains(&format!("gemini:{}", conv.session_id.to_lowercase())) {
                    continue;
                }
                let created_ms = conv.start_time.unwrap_or(modified_ms);
                if created_ms >= min_time_ms {
                    let resolved_dir = resolver.resolve_for_file(
                        &p,
                        conv.cwd.as_deref(),
                        conv.project_hash.as_deref(),
                    );
                    let file_cwd_key =
                        storage::normalize_dir_key(resolved_dir.as_deref().unwrap_or_default());
                    if !file_cwd_key.is_empty() && file_cwd_key == pane_cwd_key {
                        gemini_cwd_candidates.push((created_ms, conv.session_id, p));
                    }
                }
            }
            if gemini_cwd_candidates.len() > 1 {
                return None;
            }
            let best_gemini = gemini_cwd_candidates.pop();
            if let Some((_, sid, path)) = best_gemini {
                let saved_title =
                    sessions::resolve_saved_title(roots, Provider::Gemini, &sid, &path);
                return Some(DetectedSession {
                    provider_id: Provider::Gemini,
                    session_id: sid,
                    source_path: path.to_string_lossy().into_owned(),
                    title: saved_title,
                });
            }
        }

        // 3. Codex match when a codex/node child process is active in this pane's cwd
        if !explicit_codex && (explicit_gemini || !generic_node) {
            return None;
        }
        let mut cwd_candidates: Vec<(i64, String, PathBuf)> = Vec::new();

        for p in sessions::recent_codex_files(roots) {
            let Ok(meta) = fs::metadata(&p) else {
                continue;
            };
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if modified_ms < min_time_ms {
                continue;
            }
            let Ok(head) = storage::head(&p, 15) else {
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
                    if claimed.contains(&format!("codex:{}", sid.to_lowercase())) {
                        break;
                    }
                    let created_ms = storage::timestamp(&payload["timestamp"])
                        .or_else(|| storage::timestamp(&v["timestamp"]))
                        .unwrap_or(modified_ms);
                    if created_ms >= min_time_ms {
                        let file_cwd = payload["cwd"].as_str().unwrap_or_default();
                        if storage::normalize_dir_key(file_cwd) == pane_cwd_key {
                            cwd_candidates.push((created_ms, sid.to_owned(), p.clone()));
                        }
                    }
                    break;
                }
            }
        }
        if cwd_candidates.len() != 1 {
            return None;
        }
        let best = cwd_candidates.pop();
        if let Some((_, sid, path)) = best {
            let saved_title = sessions::resolve_saved_title(roots, Provider::Codex, &sid, &path);
            return Some(DetectedSession {
                provider_id: Provider::Codex,
                session_id: sid,
                source_path: path.to_string_lossy().into_owned(),
                title: saved_title,
            });
        }
        None
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn find_claude_session_file_checks_project_dirs_only() {
        let root = std::env::temp_dir().join(format!("sm-claude-find-{}", uuid::Uuid::new_v4()));
        let projects = root.join("projects");
        let project = projects.join("D--codes-demo");
        std::fs::create_dir_all(project.join("abc").join("subagents")).unwrap();
        std::fs::write(project.join("abc.jsonl"), "{}").unwrap();
        // 子代理目录里同名文件不应被误认为主会话
        std::fs::write(
            project.join("abc").join("subagents").join("deep.jsonl"),
            "{}",
        )
        .unwrap();

        assert_eq!(
            super::find_claude_session_file(&projects, "abc"),
            Some(project.join("abc.jsonl"))
        );
        assert_eq!(super::find_claude_session_file(&projects, "deep"), None);
        assert_eq!(
            super::find_claude_session_file(&root.join("missing"), "abc"),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
