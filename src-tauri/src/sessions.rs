use crate::{
    db,
    model::{Preview, PreviewMessage, Provider, Result, Session},
    storage::{self, Roots},
};
use chrono::{Duration as ChronoDuration, Local, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};

static SEARCH_GENERATION: AtomicU64 = AtomicU64::new(0);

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

static UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
        .expect("valid uuid regex")
});

static REMINDER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<system-reminder>.*?</system-reminder>").expect("valid reminder regex")
});

fn count_images(content: &Value) -> usize {
    content
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|b| {
                    matches!(
                        b.get("type").and_then(Value::as_str),
                        Some("image" | "input_image")
                    )
                })
                .count()
        })
        .unwrap_or(0)
}

pub fn text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.into();
    }
    content
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|b| {
                    if let Some(s) = b.as_str() {
                        return Some(s);
                    }
                    let block_type = b.get("type").and_then(Value::as_str);
                    if matches!(
                        block_type,
                        None | Some("text" | "input_text" | "output_text")
                    ) {
                        b.get("text").and_then(Value::as_str)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

pub fn candidate(provider: Provider, s: &str) -> Option<String> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    match provider {
        Provider::Claude => {
            if s.contains("<local-command-caveat>")
                || [
                    "<local-command-stdout>",
                    "<local-command-stderr>",
                    "<task-notification>",
                    "<command-name>",
                    "<command-message>",
                    "<bash-input>",
                    "<bash-stdout>",
                    "<bash-stderr>",
                ]
                .iter()
                .any(|p| s.starts_with(p))
            {
                return None;
            }
        }
        Provider::Codex => {
            if [
                "# AGENTS.md",
                "<environment_context>",
                "<user_instructions>",
                "<turn_aborted>",
                "<codex_internal_context",
                "<permissions instructions>",
                "<collaboration_mode>",
                "<subagent_notification>",
                "<system_instruction>",
                "<skills_instructions>",
            ]
            .iter()
            .any(|p| s.starts_with(p))
            {
                return None;
            }
            if s.starts_with("# Context from my IDE setup:") {
                let lines: Vec<_> = s.lines().collect();
                for (i, line) in lines.iter().enumerate().rev() {
                    if !line.trim().starts_with('#') {
                        continue;
                    }
                    let heading = line.trim().trim_start_matches('#').trim();
                    let marker = "my request for codex";
                    if heading.to_lowercase().starts_with(marker) {
                        let rest = heading[marker.len()..].trim_start();
                        if !rest.is_empty() && !rest.starts_with([':', '：', '-', '—']) {
                            continue;
                        }
                        let inline = rest.trim_start_matches([' ', ':', '：', '-', '—']);
                        let result = if inline.is_empty() {
                            lines[i + 1..].join("\n").trim().to_owned()
                        } else {
                            inline.into()
                        };
                        return (!result.is_empty()).then_some(result);
                    }
                }
                return None;
            }
        }
        Provider::Gemini => {
            if crate::gemini::is_internal_gemini_context(s) {
                return None;
            }
        }
    }
    Some(s.into())
}

fn basename(s: &str) -> String {
    s.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(s)
        .into()
}

fn mtime(p: &Path) -> Option<i64> {
    fs::metadata(p)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|t| t.as_millis() as i64)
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

pub fn live_codex(roots: &Roots) -> HashSet<String> {
    let mut result = HashSet::new();
    let candidates = scan_candidate_processes(&["codex", "node", "bun"]);
    if candidates.is_empty() {
        return result;
    }

    let mut unflagged_codex_cwds: HashSet<String> = HashSet::new();
    let mut has_any_unflagged_codex = false;

    for (name, cmd_joined, cwd) in &candidates {
        if name.contains("codex") || cmd_joined.to_ascii_lowercase().contains("codex") {
            let mut found_uuid = false;
            for m in UUID_RE.find_iter(cmd_joined) {
                result.insert(m.as_str().to_lowercase());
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
                    if result.contains(&sid_lower) {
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
            result.insert(sid);
        }
        if let Some((_, sid)) = newest_very_recent {
            result.insert(sid);
        }
    }

    result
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
    let mut result = HashSet::new();
    let candidates = scan_candidate_processes(&["gemini", "node", "bun"]);
    if candidates.is_empty() {
        return result;
    }

    let mut unflagged_cwds: HashSet<String> = HashSet::new();
    let mut has_unflagged = false;

    for (name, cmd_joined, cwd) in &candidates {
        let cmd_lower = cmd_joined.to_ascii_lowercase();
        if is_gemini_cli_process(name, &cmd_lower) {
            let mut found_uuid = false;
            for m in UUID_RE.find_iter(cmd_joined) {
                result.insert(m.as_str().to_lowercase());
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
            if result.contains(&sid_lower) {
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
            result.insert(sid);
        }
        if let Some((_, sid)) = newest_very_recent {
            result.insert(sid);
        }
    }

    result
}

const DISK_CACHE_VERSION: u32 = 1;
type StampNanos = Option<(u64, u32)>;

fn stamp_nanos(st: &fs::Metadata) -> StampNanos {
    st.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
}

#[derive(Serialize, Deserialize)]
struct DiskCachePayload {
    version: u32,
    entries: Vec<DiskCacheEntry>,
}

#[derive(Serialize, Deserialize)]
struct DiskCacheEntry {
    path: String,
    len: u64,
    stamp: StampNanos,
    session: Option<Session>,
}

#[derive(Default)]
pub struct Cache {
    entries: HashMap<PathBuf, (u64, StampNanos, Option<Session>)>,
    codex_titles: db::TitleCache,
    disk_path: Option<PathBuf>,
    dirty: bool,
}

impl Cache {
    pub fn with_disk_path(path: PathBuf) -> Self {
        let mut entries = HashMap::new();
        if let Ok(bytes) = fs::read(&path) {
            if let Ok(payload) = serde_json::from_slice::<DiskCachePayload>(&bytes) {
                if payload.version == DISK_CACHE_VERSION {
                    entries.reserve(payload.entries.len());
                    for item in payload.entries {
                        entries.insert(
                            PathBuf::from(item.path),
                            (item.len, item.stamp, item.session),
                        );
                    }
                }
            }
        }
        Self {
            entries,
            codex_titles: Default::default(),
            disk_path: Some(path),
            dirty: false,
        }
    }

    pub fn flush_to_disk(&mut self) {
        if !self.dirty {
            return;
        }
        let Some(target) = &self.disk_path else {
            self.dirty = false;
            return;
        };
        if let Some(parent) = target.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let payload = DiskCachePayload {
            version: DISK_CACHE_VERSION,
            entries: self
                .entries
                .iter()
                .map(|(k, (len, stamp, session))| DiskCacheEntry {
                    path: k.to_string_lossy().into_owned(),
                    len: *len,
                    stamp: *stamp,
                    session: session.clone(),
                })
                .collect(),
        };
        if let Ok(bytes) = serde_json::to_vec(&payload) {
            let tmp = target.with_extension("json.tmp");
            if fs::write(&tmp, &bytes).is_ok() && fs::rename(&tmp, target).is_err() {
                let _ = fs::write(target, &bytes);
                let _ = fs::remove_file(&tmp);
            }
        }
        self.dirty = false;
    }

    pub fn invalidate(&mut self) {
        if !self.entries.is_empty() {
            self.entries.clear();
            self.dirty = true;
        }
        self.codex_titles.invalidate();
    }

    pub fn invalidate_path(&mut self, path: &Path) {
        if self.entries.remove(path).is_some() {
            self.dirty = true;
        }
    }

    pub fn invalidate_codex_titles(&mut self) {
        self.codex_titles.invalidate();
    }

    pub fn cached_project_dirs(&self) -> Vec<String> {
        let mut set = HashSet::new();
        for (_, _, sess) in self.entries.values() {
            if let Some(dir) = sess.as_ref().and_then(|s| s.project_dir.as_deref()) {
                if !dir.trim().is_empty() {
                    set.insert(dir.to_owned());
                }
            }
        }
        set.into_iter().collect()
    }
}

pub fn scan(
    roots: &Roots,
    provider: Provider,
    cache: &mut Cache,
    overrides: &HashMap<String, (String, bool)>,
) -> Vec<Session> {
    scan_with_known_dirs(roots, provider, cache, overrides, &[])
}

pub fn scan_with_known_dirs(
    roots: &Roots,
    provider: Provider,
    cache: &mut Cache,
    overrides: &HashMap<String, (String, bool)>,
    known_dirs: &[String],
) -> Vec<Session> {
    let titles = if provider == Provider::Codex {
        db::titles_cached(roots, &mut cache.codex_titles)
    } else {
        HashMap::new()
    };
    let running = match provider {
        Provider::Claude => live(roots),
        Provider::Codex => live_codex(roots),
        Provider::Gemini => live_gemini(roots),
    };
    let paths: Vec<_> = if provider == Provider::Gemini {
        crate::gemini::chat_files(&roots.gemini.join("tmp"))
    } else {
        roots
            .session_roots(provider)
            .iter()
            .flat_map(|r| storage::files(r))
            .filter(|p| {
                let name = p.file_name().unwrap_or_default().to_string_lossy();
                if provider == Provider::Claude {
                    name.ends_with(".jsonl")
                        && !name.starts_with("agent-")
                        && name != "journal.jsonl"
                } else {
                    name.ends_with(".jsonl")
                        || (name.ends_with(".jsonl.zst") && !p.with_extension("").exists())
                }
            })
            .collect()
    };
    let seen_roots = roots.session_roots(provider);
    let seen_paths: HashSet<PathBuf> = paths.iter().cloned().collect();
    let before_len = cache.entries.len();
    cache
        .entries
        .retain(|k, _| !seen_roots.iter().any(|r| k.starts_with(r)) || seen_paths.contains(k));
    if cache.entries.len() != before_len {
        cache.dirty = true;
    }

    let mut gemini_resolver = (provider == Provider::Gemini).then(|| {
        let mut r = crate::gemini::ProjectResolver::load(roots);
        r.seed_known_dirs(known_dirs.iter().map(String::as_str));
        r
    });

    let mut result = Vec::new();
    for path in paths {
        let Ok(st) = fs::metadata(&path) else {
            continue;
        };
        let key = (st.len(), stamp_nanos(&st));
        let cached = cache
            .entries
            .get(&path)
            .filter(|e| e.0 == key.0 && e.1 == key.1);
        let meta = if let Some(e) = cached {
            let mut cached_sess = e.2.clone();
            if let (Some(ref mut s), Some(ref mut resolver)) =
                (&mut cached_sess, &mut gemini_resolver)
            {
                if s.project_dir.is_none() {
                    if let Some(healed_dir) = resolver.resolve_for_file(&path, None, None) {
                        if s.title_source == "dir" && s.title.is_none() {
                            let dir_base = healed_dir
                                .trim_end_matches(['/', '\\'])
                                .rsplit(['/', '\\'])
                                .next()
                                .unwrap_or(&healed_dir)
                                .to_owned();
                            s.title = Some(storage::truncate(&dir_base, 160));
                        }
                        s.project_dir = Some(healed_dir);
                        cache
                            .entries
                            .insert(path.clone(), (key.0, key.1, Some(s.clone())));
                        cache.dirty = true;
                    }
                }
            }
            cached_sess
        } else {
            let scanned = if let Some(ref mut resolver) = gemini_resolver {
                crate::gemini::scan_file(&path, resolver)
            } else {
                scan_file(&path, provider)
            };
            match scanned {
                Ok(s) => {
                    cache
                        .entries
                        .insert(path.clone(), (key.0, key.1, s.clone()));
                    cache.dirty = true;
                    s
                }
                Err(_) => continue,
            }
        };
        if let Some(mut session) = meta {
            session.running = running.contains(&session.session_id)
                || running.contains(&session.session_id.to_lowercase());
            if provider == Provider::Codex {
                if let Some(title) = overrides
                    .get(&session.session_id)
                    .map(|v| &v.0)
                    .or_else(|| titles.get(&session.session_id))
                {
                    session.title = Some(storage::truncate(title, 160));
                    session.title_source = "custom".into();
                }
            }
            result.push(session);
        }
    }

    // Deduplicate Gemini sessions by session_id when both legacy `.json` and migrated `.jsonl` exist with distinct timestamps
    if provider == Provider::Gemini && result.len() > 1 {
        let mut by_id: HashMap<String, Session> = HashMap::with_capacity(result.len());
        for sess in result {
            if let Some(existing) = by_id.get(&sess.session_id) {
                let sess_jsonl = sess.source_path.ends_with(".jsonl");
                let exist_jsonl = existing.source_path.ends_with(".jsonl");
                let replace = (sess_jsonl && !exist_jsonl)
                    || (sess_jsonl == exist_jsonl
                        && sess.last_active_at.unwrap_or(0) > existing.last_active_at.unwrap_or(0));
                if replace {
                    by_id.insert(sess.session_id.clone(), sess);
                }
            } else {
                by_id.insert(sess.session_id.clone(), sess);
            }
        }
        result = by_id.into_values().collect();
    }
    result.sort_by(|a, b| {
        b.running
            .cmp(&a.running)
            .then_with(|| {
                b.last_active_at
                    .or(b.created_at)
                    .cmp(&a.last_active_at.or(a.created_at))
            })
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
    cache.flush_to_disk();
    result
}

fn apply_claude_marker(
    v: &Value,
    custom: &mut Option<String>,
    auto: &mut Option<String>,
    legacy: &mut Option<String>,
    relocated: &mut Option<String>,
) {
    if v["type"] == "custom-title" {
        *custom = custom.take().or_else(|| nonempty(&v["customTitle"]));
    }
    if v["type"] == "ai-title" {
        *auto = auto.take().or_else(|| nonempty(&v["aiTitle"]));
    }
    if v["type"] == "summary" {
        *legacy = legacy.take().or_else(|| nonempty(&v["summary"]));
    }
    if v["type"] == "relocated" {
        *relocated = relocated.take().or_else(|| nonempty(&v["relocatedCwd"]));
    }
}

fn scan_file(path: &Path, provider: Provider) -> Result<Option<Session>> {
    let head = if provider == Provider::Claude {
        storage::head_skipping(
            path,
            40,
            "{\"type\":\"file-history-snapshot\"",
            2 * 1024 * 1024,
        )?
    } else {
        storage::head(path, 40)?
    };
    let compressed = path.extension().is_some_and(|e| e == "zst");
    let tail = if compressed {
        Vec::new()
    } else {
        storage::tail(path)?
    };
    let mut id = None;
    let mut cwd = None;
    let mut created = None;
    let mut first = None;
    let mut head_assistant_summary = None;
    let mut head_user_summary = None;
    for v in &head {
        created = created.or_else(|| storage::timestamp(&v["timestamp"]));
        if provider == Provider::Claude {
            id = id.or_else(|| v["sessionId"].as_str().map(str::to_owned));
            cwd = cwd.or_else(|| v["cwd"].as_str().map(str::to_owned));
            if v["isMeta"] != true && v["isSidechain"] != true {
                if v["type"] == "user" {
                    let cand = candidate(provider, &text(&v["message"]["content"]));
                    if first.is_none() {
                        first.clone_from(&cand);
                    }
                    if cand.is_some() {
                        head_user_summary = cand;
                    }
                } else if v["type"] == "assistant" {
                    if let Some(cand) = candidate(provider, &text(&v["message"]["content"])) {
                        head_assistant_summary = Some(cand);
                    }
                }
            }
        } else {
            let p = &v["payload"];
            if v["type"] == "session_meta" {
                if p["source"].get("subagent").is_some() {
                    return Ok(None);
                }
                id = p["id"]
                    .as_str()
                    .or(p["session_id"].as_str())
                    .map(str::to_owned);
                cwd = p["cwd"].as_str().map(str::to_owned);
                created = created.or_else(|| storage::timestamp(&p["timestamp"]));
            }
            if v["type"] == "response_item" && p["type"] == "message" {
                if p["role"] == "user" {
                    let cand = candidate(provider, &text(&p["content"]));
                    if first.is_none() {
                        first.clone_from(&cand);
                    }
                    if cand.is_some() {
                        head_user_summary = cand;
                    }
                } else if p["role"] == "assistant" {
                    if let Some(cand) = candidate(provider, &text(&p["content"])) {
                        head_assistant_summary = Some(cand);
                    }
                }
            }
        }
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let id = id.or_else(|| UUID_RE.find(&name).map(|m| m.as_str().to_owned()));
    let Some(id) = id else {
        return Ok(None);
    };
    let mut last = None;
    let mut summary = None;
    let mut custom = None;
    let mut auto = None;
    let mut legacy = None;
    let mut relocated = None;
    for v in tail.iter().rev() {
        last = last.or_else(|| storage::timestamp(&v["timestamp"]));
        if provider == Provider::Claude {
            apply_claude_marker(v, &mut custom, &mut auto, &mut legacy, &mut relocated);
            let kind = v["type"].as_str().unwrap_or_default();
            if summary.is_none()
                && (kind == "user" || kind == "assistant")
                && v["isMeta"] != true
                && v["isSidechain"] != true
            {
                summary = candidate(provider, &text(&v["message"]["content"]));
            }
        } else if summary.is_none()
            && v["type"] == "response_item"
            && v["payload"]["type"] == "message"
            && matches!(v["payload"]["role"].as_str(), Some("user" | "assistant"))
        {
            summary = candidate(provider, &text(&v["payload"]["content"]));
        }
    }
    if provider == Provider::Claude && !compressed && (custom.is_none() || relocated.is_none()) {
        if let Ok(markers) = storage::claude_markers(path) {
            for v in markers.iter().rev() {
                apply_claude_marker(v, &mut custom, &mut auto, &mut legacy, &mut relocated);
            }
        }
    }
    if summary.is_none() {
        summary = head_assistant_summary.or(head_user_summary);
    }
    cwd = relocated.or(cwd);
    let (title, source) = if custom.is_some() {
        (custom, "custom")
    } else if auto.is_some() || legacy.is_some() {
        (auto.or(legacy), "auto")
    } else if first.is_some() {
        (first, "firstMessage")
    } else {
        (cwd.as_ref().map(|s| basename(s)), "dir")
    };
    Ok(Some(Session {
        provider_id: provider,
        session_id: id.clone(),
        title: title.map(|s| storage::truncate(&s, 160)),
        title_source: source.into(),
        summary: summary.map(|s| storage::truncate(&s, 240)),
        project_dir: cwd,
        created_at: created,
        last_active_at: last.or_else(|| mtime(path)),
        source_path: path.to_string_lossy().into(),
        resume_command: provider.command(&id),
        archived: path
            .components()
            .any(|c| c.as_os_str() == "archived_sessions"),
        running: false,
    }))
}

fn nonempty(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
}

fn truncate_utf8(s: &mut String, max_bytes: usize) {
    if s.len() <= max_bytes {
        return;
    }
    let mut end = max_bytes;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
}

pub fn preview(path: &Path, provider: Provider) -> Result<Preview> {
    if provider == Provider::Gemini {
        return crate::gemini::preview(path);
    }
    use std::io::{BufRead, Read};
    const MAX_PREVIEW_MESSAGES: usize = 500;
    const MAX_PREVIEW_BYTES: usize = 1024 * 1024;

    let mut input = storage::reader(path)?;
    let mut messages: VecDeque<(Option<String>, PreviewMessage)> = VecDeque::new();
    let mut uuid_to_parent: HashMap<String, Option<String>> = HashMap::new();
    let mut tip_uuid: Option<String> = None;
    let mut consumed = 0usize;
    let mut total_bytes = 0usize;
    let mut truncated = false;
    let mut previous_id = String::new();

    loop {
        let mut line = String::new();
        let n = input
            .by_ref()
            .take(8 * 1024 * 1024 + 1)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        consumed += n;
        if consumed > storage::MAX_HISTORY as usize || n > 8 * 1024 * 1024 {
            truncated = true;
            break;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        let mut rec_uuid: Option<String> = None;
        let (p, role) = if provider == Provider::Claude {
            if let Some(u) = v["uuid"].as_str().filter(|s| !s.is_empty()) {
                let parent = v["parentUuid"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                uuid_to_parent.insert(u.to_owned(), parent);
                rec_uuid = Some(u.to_owned());
            }
            let kind = v["type"].as_str().unwrap_or_default();
            if (kind != "user" && kind != "assistant")
                || v["isMeta"] == true
                || v["isSidechain"] == true
            {
                continue;
            }
            if let Some(ref u) = rec_uuid {
                tip_uuid = Some(u.clone());
            }
            (&v["message"], kind)
        } else {
            if v["type"] != "response_item" || v["payload"]["type"] != "message" {
                continue;
            }
            let p = &v["payload"];
            let role = p["role"].as_str().unwrap_or_default();
            if role != "user" && role != "assistant" {
                continue;
            }
            (p, role)
        };

        let image_count = if role == "user" {
            count_images(&p["content"])
        } else {
            0
        };
        let clean = REMINDER_RE
            .replace_all(&text(&p["content"]), "")
            .trim()
            .to_owned();
        let mut body = match candidate(provider, &clean) {
            Some(b) if image_count == 1 => format!("[图片附件]\n{b}"),
            Some(b) if image_count > 1 => format!("[{image_count} 张图片附件]\n{b}"),
            Some(b) => b,
            None if image_count == 1 => "[图片附件]".into(),
            None if image_count > 1 => format!("[{image_count} 张图片附件]"),
            None => continue,
        };
        if body.len() > MAX_PREVIEW_BYTES {
            truncate_utf8(&mut body, MAX_PREVIEW_BYTES);
            truncated = true;
        }
        let id = p["id"].as_str().unwrap_or_default();
        if provider == Provider::Claude
            && role == "assistant"
            && !id.is_empty()
            && previous_id == id
            && messages.back().is_some_and(|(_, m)| m.role == role)
        {
            let (last_u, m) = messages.back_mut().expect("checked back exists");
            if rec_uuid.is_some() {
                *last_u = rec_uuid;
            }
            let before = m.text.len();
            if body.starts_with(&m.text) {
                m.text = body;
            } else if !m.text.ends_with(&body) {
                m.text.push('\n');
                m.text.push_str(&body);
            }
            if m.text.len() > MAX_PREVIEW_BYTES {
                truncate_utf8(&mut m.text, MAX_PREVIEW_BYTES);
                truncated = true;
            }
            total_bytes = total_bytes + m.text.len() - before;
        } else {
            total_bytes += body.len();
            messages.push_back((
                rec_uuid,
                PreviewMessage {
                    role: role.into(),
                    ts: storage::timestamp(&v["timestamp"]),
                    text: body,
                },
            ));
        }
        previous_id = id.into();

        while messages.len() > MAX_PREVIEW_MESSAGES
            || (total_bytes > MAX_PREVIEW_BYTES && messages.len() > 1)
        {
            if let Some((_, removed)) = messages.pop_front() {
                total_bytes = total_bytes.saturating_sub(removed.text.len());
                truncated = true;
            }
        }
    }

    let final_messages: Vec<PreviewMessage> =
        if provider == Provider::Claude && tip_uuid.is_some() && !uuid_to_parent.is_empty() {
            let mut active = HashSet::new();
            let mut curr = tip_uuid.as_deref();
            while let Some(u) = curr {
                if !active.insert(u) {
                    break;
                }
                curr = uuid_to_parent.get(u).and_then(Option::as_deref);
            }
            messages
                .into_iter()
                .filter(|(u, _)| u.as_deref().is_none_or(|id| active.contains(id)))
                .map(|(_, m)| m)
                .collect()
        } else {
            messages.into_iter().map(|(_, m)| m).collect()
        };

    Ok(Preview {
        messages: final_messages,
        truncated,
    })
}

/// Resolve a session's saved custom or auto title (if any) for auto-detected panes.
pub fn resolve_saved_title(
    roots: &Roots,
    provider: Provider,
    session_id: &str,
    path: &Path,
) -> Option<String> {
    if provider == Provider::Codex {
        let titles = db::titles(roots);
        return titles
            .get(session_id)
            .map(|t| storage::truncate(t, 160))
            .filter(|s| !s.is_empty());
    }
    if provider == Provider::Gemini {
        let mut resolver = crate::gemini::ProjectResolver::load(roots);
        let s = crate::gemini::scan_file(path, &mut resolver).ok()??;
        return (s.title_source == "custom").then_some(s.title).flatten();
    }
    let Ok(meta) = scan_file(path, Provider::Claude) else {
        return None;
    };
    let s = meta?;
    if s.title_source == "custom" || s.title_source == "auto" {
        s.title
    } else {
        None
    }
}

fn extract_match_snippet(text: &str, query_lower: &str) -> Option<String> {
    let clean = storage::truncate(text, 4000);
    if clean.is_empty() {
        return None;
    }
    let lower = clean.to_lowercase();
    let byte_idx = lower.find(query_lower)?;
    let match_char_idx = lower[..byte_idx].chars().count();
    let query_char_len = query_lower.chars().count();
    let chars: Vec<char> = clean.chars().collect();
    let start = match_char_idx.saturating_sub(28);
    let end = (match_char_idx + query_char_len + 44).min(chars.len());
    let mut snippet: String = chars[start..end].iter().collect();
    if start > 0 {
        snippet = format!("…{}", snippet.trim_start());
    }
    if end < chars.len() {
        snippet = format!("{}…", snippet.trim_end());
    }
    Some(snippet)
}

/// Fast streaming full-text search across local Claude, Codex & Gemini conversation histories.
/// Returns `sessionId -> matched context snippet` for up to 120 matching sessions.
pub fn search_contents(roots: &Roots, query: &str) -> HashMap<String, String> {
    search_contents_impl(roots, query, false)
}

/// Same as [`search_contents`], but abandons the scan as soon as a newer call starts. Used by
/// the UI search box so stale keystrokes never keep the disk busy.
pub fn search_contents_latest(roots: &Roots, query: &str) -> HashMap<String, String> {
    search_contents_impl(roots, query, true)
}

fn search_contents_impl(roots: &Roots, query: &str, cancellable: bool) -> HashMap<String, String> {
    use std::io::{BufRead, Read};
    const MAX_MATCHED_SESSIONS: usize = 120;
    const MAX_SEARCH_FILE_BYTES: u64 = 32 * 1024 * 1024;

    let trimmed = query.trim();
    if trimmed.chars().count() < 2 {
        return HashMap::new();
    }
    let my_gen = if cancellable {
        SEARCH_GENERATION.fetch_add(1, Ordering::Relaxed) + 1
    } else {
        0
    };
    let superseded = || cancellable && SEARCH_GENERATION.load(Ordering::Relaxed) != my_gen;
    let q_lower = trimmed.to_lowercase();
    let mut hits = HashMap::new();

    for provider in [Provider::Claude, Provider::Codex] {
        let mut paths: Vec<_> = roots
            .session_roots(provider)
            .iter()
            .flat_map(|r| storage::files(r))
            .filter(|p| {
                let name = p.file_name().unwrap_or_default().to_string_lossy();
                if provider == Provider::Claude {
                    name.ends_with(".jsonl")
                        && !name.starts_with("agent-")
                        && name != "journal.jsonl"
                } else {
                    name.ends_with(".jsonl")
                        || (name.ends_with(".jsonl.zst") && !p.with_extension("").exists())
                }
            })
            .collect();
        paths.sort_by_cached_key(|p| std::cmp::Reverse(mtime(p).unwrap_or(0)));

        for path in paths {
            if hits.len() >= MAX_MATCHED_SESSIONS || superseded() {
                return hits;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.len() > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            let mut session_id = UUID_RE.find(&name).map(|m| m.as_str().to_owned());
            let Ok(mut reader) = storage::reader(&path) else {
                continue;
            };
            let mut consumed = 0usize;
            let mut line = String::with_capacity(4096);
            loop {
                line.clear();
                if line.capacity() > 64 * 1024 {
                    line.shrink_to(4096);
                }
                let Ok(n) = reader
                    .by_ref()
                    .take(2 * 1024 * 1024 + 1)
                    .read_line(&mut line)
                else {
                    break;
                };
                if n == 0 {
                    break;
                }
                consumed += n;
                if consumed > MAX_SEARCH_FILE_BYTES as usize || n > 2 * 1024 * 1024 {
                    break;
                }
                if session_id.is_none() && consumed <= 64 * 1024 {
                    if let Ok(v) = serde_json::from_str::<Value>(&line) {
                        session_id = if provider == Provider::Claude {
                            v["sessionId"].as_str().map(str::to_owned)
                        } else if v["type"] == "session_meta" {
                            v["payload"]["id"]
                                .as_str()
                                .or_else(|| v["payload"]["session_id"].as_str())
                                .map(str::to_owned)
                        } else {
                            None
                        };
                    }
                }
                let may_match = line.to_lowercase().contains(&q_lower)
                    || (!q_lower.is_ascii() && line.contains("\\u"));
                if !may_match {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if session_id.is_none() && provider == Provider::Claude {
                    session_id = v["sessionId"].as_str().map(str::to_owned);
                }
                let raw_text = if provider == Provider::Claude {
                    let kind = v["type"].as_str().unwrap_or_default();
                    if (kind != "user" && kind != "assistant")
                        || v["isMeta"] == true
                        || v["isSidechain"] == true
                    {
                        continue;
                    }
                    text(&v["message"]["content"])
                } else {
                    if v["type"] != "response_item" || v["payload"]["type"] != "message" {
                        continue;
                    }
                    let role = v["payload"]["role"].as_str().unwrap_or_default();
                    if role != "user" && role != "assistant" {
                        continue;
                    }
                    text(&v["payload"]["content"])
                };
                let clean = REMINDER_RE.replace_all(&raw_text, "");
                let Some(body) = candidate(provider, &clean) else {
                    continue;
                };
                if let Some(snippet) = extract_match_snippet(&body, &q_lower) {
                    if let Some(sid) = session_id {
                        hits.insert(sid.to_lowercase(), snippet);
                    }
                    break;
                }
            }
        }
    }

    // Stream-search Gemini CLI `.jsonl` & `.json` conversations (4 KiB line buffer pre-filter + full delta resolution)
    let mut gemini_paths = crate::gemini::chat_files(&roots.gemini.join("tmp"));
    gemini_paths.sort_by_cached_key(|p| std::cmp::Reverse(mtime(p).unwrap_or(0)));
    for path in gemini_paths {
        if hits.len() >= MAX_MATCHED_SESSIONS || superseded() {
            return hits;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let Ok(mut reader) = storage::reader(&path) else {
            continue;
        };
        let mut consumed = 0usize;
        let mut may_match = false;
        let mut line = String::with_capacity(4096);
        loop {
            line.clear();
            if line.capacity() > 64 * 1024 {
                line.shrink_to(4096);
            }
            let Ok(n) = reader
                .by_ref()
                .take(2 * 1024 * 1024 + 1)
                .read_line(&mut line)
            else {
                break;
            };
            if n == 0 {
                break;
            }
            consumed += n;
            if consumed > MAX_SEARCH_FILE_BYTES as usize || n > 2 * 1024 * 1024 {
                break;
            }
            if line.to_lowercase().contains(&q_lower)
                || (!q_lower.is_ascii() && line.contains("\\u"))
            {
                may_match = true;
                break;
            }
        }
        if !may_match {
            continue;
        }
        let Ok(Some(conv)) = crate::gemini::load_conversation(&path) else {
            continue;
        };
        for m in &conv.messages {
            if m.role != "user" && m.role != "gemini" {
                continue;
            }
            if crate::gemini::is_internal_gemini_context(&m.text)
                || crate::gemini::is_internal_gemini_slash_cmd(&m.role, &m.text)
            {
                continue;
            }
            if let Some(snippet) = extract_match_snippet(&m.text, &q_lower) {
                hits.insert(conv.session_id.to_lowercase(), snippet);
                break;
            }
        }
    }

    hits
}
