use super::cache::{content_revision, Cache, CachedFile};
use super::live::{codex_activity, gemini_activity, live};
use super::{basename, candidate, editable_title, mtime, session_excerpt, session_file_id, text};
use crate::db;
use crate::model::{Provider, Result, Session};
use crate::storage::{self, Roots};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

pub(super) fn session_files(
    roots: &Roots,
    provider: Provider,
    issues: &mut storage::ScanIssues,
) -> Vec<PathBuf> {
    if provider == Provider::Gemini {
        crate::gemini::chat_files_checked(&roots.gemini.join("tmp"), issues)
    } else {
        roots
            .session_roots(provider)
            .iter()
            .flat_map(|r| issues.files(r))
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
    }
}

/// Both search and listing must pick the same record, including on timestamp ties.
pub(super) fn gemini_priority(path: &str, active: Option<i64>) -> (bool, i64, &str) {
    (path.ends_with(".jsonl"), active.unwrap_or_default(), path)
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
    scan_checked(
        roots,
        provider,
        cache,
        overrides,
        known_dirs,
        &mut storage::ScanIssues::default(),
        None,
    )
}

pub(crate) fn scan_checked(
    roots: &Roots,
    provider: Provider,
    cache: &mut Cache,
    overrides: &HashMap<String, (String, bool)>,
    known_dirs: &[String],
    issues: &mut storage::ScanIssues,
    mut deferred: Option<&mut bool>,
) -> Vec<Session> {
    let titles = if provider == Provider::Codex {
        db::titles_cached(roots, &mut cache.codex_titles)
    } else {
        HashMap::new()
    };
    let (running, possible) = match provider {
        Provider::Claude => (live(roots), HashSet::new()),
        Provider::Codex => codex_activity(roots),
        Provider::Gemini => gemini_activity(roots),
    };
    let paths = session_files(roots, provider, issues);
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
        let st = match fs::metadata(&path) {
            Ok(st) => st,
            Err(e) => {
                issues.record(&path, e);
                continue;
            }
        };
        let revision = content_revision(&st);
        let mut temporary = None;
        if cache
            .entries
            .get(&path)
            .is_none_or(|e| e.revision != revision)
        {
            // On first paint return the trusted header/registry identity right
            // away. Don't publish a stale excerpt while verifying rollbacks.
            let quick = deferred.is_some()
                && provider == Provider::Codex
                && (st.len() > 8 * 1024 * 1024 || path.extension().is_some_and(|e| e == "zst"));
            let mut location = None;
            let mut warning = None;
            let scanned = if let Some(resolver) = gemini_resolver.as_mut() {
                crate::gemini::scan_with_location(
                    &path,
                    resolver,
                    location.get_or_insert_default(),
                    &mut warning,
                )
            } else {
                scan_record(&path, provider, st.len(), &mut warning, quick)
            };
            match scanned {
                Ok(session) => {
                    let item = CachedFile {
                        revision,
                        session,
                        location,
                        warning,
                    };
                    if quick {
                        if let Some(flag) = deferred.as_mut() {
                            **flag = true;
                        }
                        temporary = Some(item);
                    } else {
                        cache.entries.insert(path.clone(), item);
                        cache.dirty = true;
                    }
                }
                Err(e) => {
                    issues.record(&path, e);
                    continue;
                }
            }
        }
        let entry = temporary.as_ref().unwrap_or_else(|| &cache.entries[&path]);
        if let Some(warning) = &entry.warning {
            issues.record(&path, warning);
        }
        if let Some(mut session) = entry.session.clone() {
            session.content_revision.clone_from(&entry.revision);
            // Registry/marker changes and other providers' known directories have
            // independent lifetimes. Re-resolve using the original record hints.
            if let (Some(location), Some(resolver)) = (&entry.location, gemini_resolver.as_mut()) {
                session.project_dir = resolver.resolve_for_file(
                    &path,
                    location.cwd.as_deref(),
                    location.project_hash.as_deref(),
                );
                if session.title_source == "dir" {
                    session.title = session
                        .project_dir
                        .as_deref()
                        .map(|d| session_excerpt(&basename(d), 160));
                }
            }
            let session_id = session.session_id.to_ascii_lowercase();
            session.running =
                running.contains(&session.session_id) || running.contains(&session_id);
            session.possibly_running = !session.running && possible.contains(&session_id);
            if provider == Provider::Codex {
                if let Some(title) = overrides
                    .get(&session.session_id)
                    .map(|v| &v.0)
                    .or_else(|| titles.get(&session.session_id))
                {
                    session.title = Some(session_excerpt(title, 160));
                    session.editable_title = editable_title(title);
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
                if gemini_priority(&sess.source_path, sess.last_active_at)
                    > gemini_priority(&existing.source_path, existing.last_active_at)
                {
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
    if cache
        .last_flush
        .is_none_or(|last| last.elapsed() >= Duration::from_secs(5))
    {
        cache.flush_to_disk();
    }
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

pub(super) fn scan_file(path: &Path, provider: Provider) -> Result<Option<Session>> {
    let len = fs::metadata(path).map_err(|e| e.to_string())?.len();
    scan_record(path, provider, len, &mut None, false)
}

enum RollbackCheck {
    Unchanged,
    Replay,
}

// storage::tail already decodes the entire short JSONL file. In a longer
// rollout a rollback can be anywhere, including across a decoder buffer
// boundary. Probe bytes only, replaying the timeline solely on a possible
// marker. Unicode escapes for ASCII letters and '_' also require a replay.
fn check_codex_rollback(
    path: &Path,
    compressed: bool,
    len: u64,
    tail: &[Value],
) -> Result<RollbackCheck> {
    if compressed || len > storage::MAX_HISTORY {
        return Ok(RollbackCheck::Replay);
    }
    if tail
        .iter()
        .any(|r| r["type"] == "event_msg" && r["payload"]["type"] == "thread_rolled_back")
    {
        return Ok(RollbackCheck::Replay);
    }
    if len <= 256 * 1024 {
        return Ok(RollbackCheck::Unchanged);
    }
    static MARKER: LazyLock<regex::bytes::Regex> = LazyLock::new(|| {
        regex::bytes::Regex::new(r#"(?-u)"thread_rolled_back"|\\u00[567]"#)
            .expect("valid rollback marker")
    });
    const OVERLAP: usize = b"\"thread_rolled_back\"".len() - 1;
    let mut input = storage::reader(path)?.take(storage::MAX_HISTORY + 1);
    let mut chunk = vec![0_u8; 64 * 1024];
    let mut carry = 0;
    loop {
        let n = input.read(&mut chunk[carry..]).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(RollbackCheck::Unchanged);
        }
        if input.limit() == 0 {
            return Ok(RollbackCheck::Replay);
        }
        let end = carry + n;
        if MARKER.is_match(&chunk[..end]) {
            return Ok(RollbackCheck::Replay);
        }
        carry = OVERLAP.min(end);
        chunk.copy_within(end - carry..end, 0);
    }
}

fn scan_record(
    path: &Path,
    provider: Provider,
    len: u64,
    warning: &mut Option<String>,
    quick: bool,
) -> Result<Option<Session>> {
    let head = if provider == Provider::Claude {
        storage::head_skipping(
            path,
            40,
            "{\"type\":\"file-history-snapshot\"",
            2 * 1024 * 1024,
        )
    } else {
        storage::head(path, 40)
    }
    .or_else(|_| storage::display_header(path))?;
    let compressed = path.extension().is_some_and(|e| e == "zst");
    let tail = if compressed || quick {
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
    let id = id.or_else(|| session_file_id(path).map(str::to_owned));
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
    // A legacy Codex rollback invalidates excerpts derived independently from head/tail.
    if quick {
        first = None;
        summary = None;
    } else if provider == Provider::Codex {
        match check_codex_rollback(path, compressed, len, &tail)? {
            RollbackCheck::Unchanged => {}
            RollbackCheck::Replay => {
                super::dialog::with_index(path, provider, &|| Ok(()), |idx| {
                    warning.clone_from(&idx.warning);
                    first = idx
                        .visible
                        .iter()
                        .find(|m| m.role == "user")
                        .map(|m| m.text.clone());
                    summary = idx.visible.last().map(|m| m.text.clone());
                    last = idx.visible.last().and_then(|m| m.ts).or(last);
                    Ok(())
                })?;
            }
        }
        if warning.is_some() {
            first = None;
            summary = None;
        }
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
        editable_title: title
            .as_deref()
            .filter(|_| source == "custom")
            .and_then(editable_title),
        content_revision: String::new(),
        title: title.map(|s| session_excerpt(&s, 160)),
        title_source: source.into(),
        summary: summary.map(|s| session_excerpt(&s, 240)),
        project_dir: cwd,
        created_at: created,
        last_active_at: last.or_else(|| mtime(path)),
        source_path: path.to_string_lossy().into(),
        resume_command: provider.command(&id),
        archived: path
            .components()
            .any(|c| c.as_os_str() == "archived_sessions"),
        running: false,
        possibly_running: false,
    }))
}

fn nonempty(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::has_image_path;
    use serde_json::json;

    #[test]
    fn native_image_paths_stay_in_the_transcript_only() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots {
            claude: dir.path().join("claude"),
            codex: dir.path().join("codex"),
            gemini: dir.path().join("gemini"),
            sqlite_home: None,
        };
        let mut resolver = crate::gemini::ProjectResolver::load(&roots);
        let path = dir.path().join("session-test.jsonl");
        let file = format!("/tmp/{}/sm-feishu-abc123.jpg", "a/".repeat(140));
        let directive =
            format!("请查看本机图片「{file}」。如果无法读取，请说明原因，不要猜测图片内容。");
        let caption = "这张图哪里需要修改？";
        for prompt in [
            format!("{directive}\n{caption}"),
            format!("{caption}\n{directive}"),
        ] {
            for provider in [Provider::Claude, Provider::Codex, Provider::Gemini] {
                let row = match provider {
                    Provider::Claude => json!({
                        "type":"user","sessionId":"test","message":{"content":prompt}
                    }),
                    Provider::Codex => json!({
                        "type":"response_item","payload":{
                            "type":"message","role":"user","content":[{"type":"input_text","text":prompt}]
                        }
                    }),
                    Provider::Gemini => json!({
                        "sessionId":"test","messages":[{"id":"m","type":"user","content":[{"text":prompt}]}]
                    }),
                };
                let mut raw = String::new();
                if provider == Provider::Codex {
                    raw.push_str("{\"type\":\"session_meta\",\"payload\":{\"id\":\"test\"}}\n");
                }
                raw.push_str(&row.to_string());
                raw.push('\n');
                fs::write(&path, &raw).unwrap();
                let session = if provider == Provider::Gemini {
                    crate::gemini::scan_file(&path, &mut resolver)
                } else {
                    scan_file(&path, provider)
                }
                .unwrap()
                .unwrap();
                assert_eq!(session.title.as_deref(), Some(caption));
                assert_eq!(session.summary.as_deref(), Some(caption));
                assert_eq!(
                    candidate(provider, &prompt).as_deref(),
                    Some(prompt.as_str())
                );
                let preview = crate::sessions::preview(&path, provider).unwrap();
                assert_eq!(preview.messages[0].text, prompt);
                assert_eq!(fs::read_to_string(&path).unwrap(), raw);
            }
        }
    }

    #[test]
    fn clipped_titles_and_assistant_path_echoes_are_safe_to_display() {
        let clipped = "请查看本机图片「/tmp/private/subdir…";
        assert!(has_image_path(clipped));
        assert_eq!(session_excerpt(clipped, 160), "图片任务");
        assert_eq!(
            session_excerpt(r"请解释 请查看本机图片「C:\temp\partial…", 160),
            "请解释"
        );
        assert_eq!(
            session_excerpt("文件在 /tmp/sm-feishu-abcdefghijklmnopqrstuvwx.png旁", 240),
            "图片任务"
        );
        assert!(!has_image_path("检查 /sm-feishu-test 仓库"));
        assert_eq!(session_excerpt("一般文字\n换行", 240), "一般文字 换行");
        assert_eq!(
            session_excerpt("请查看本机图片「说明文档」", 160),
            "请查看本机图片「说明文档」"
        );
    }
}
