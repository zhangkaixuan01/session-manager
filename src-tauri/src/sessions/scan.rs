use super::cache::{stamp_nanos, Cache};
use super::{basename, candidate, mtime, text, UUID_RE};
use super::{live, live_codex, live_gemini};
use crate::db;
use crate::model::{Provider, Result, Session};
use crate::storage::{self, Roots};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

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
    )
}

pub(crate) fn scan_checked(
    roots: &Roots,
    provider: Provider,
    cache: &mut Cache,
    overrides: &HashMap<String, (String, bool)>,
    known_dirs: &[String],
    issues: &mut storage::ScanIssues,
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
        let st = match fs::metadata(&path) {
            Ok(st) => st,
            Err(e) => {
                issues.record(&path, e);
                continue;
            }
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
                Err(e) => {
                    issues.record(&path, e);
                    continue;
                }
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
