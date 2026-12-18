use crate::{
    db,
    model::{Preview, PreviewMessage, Provider, Result, Session},
    storage::{self, Roots},
};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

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

pub fn live_by_pid(roots: &Roots) -> HashMap<u32, String> {
    let mut result = HashMap::new();
    let system = sysinfo::System::new_with_specifics(
        sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
    );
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

pub fn live(roots: &Roots) -> HashSet<String> {
    live_by_pid(roots).into_values().collect()
}

pub fn live_codex() -> HashSet<String> {
    let mut result = HashSet::new();
    let system =
        sysinfo::System::new_with_specifics(sysinfo::RefreshKind::nothing().with_processes(
            sysinfo::ProcessRefreshKind::nothing().with_cmd(sysinfo::UpdateKind::OnlyIfNotSet),
        ));
    for process in system.processes().values() {
        let name = process.name().to_string_lossy().to_lowercase();
        let cmd_joined = process
            .cmd()
            .iter()
            .map(|s| s.to_string_lossy())
            .collect::<Vec<_>>()
            .join(" ");
        if name.contains("codex") || cmd_joined.contains("codex") {
            for m in UUID_RE.find_iter(&cmd_joined) {
                result.insert(m.as_str().to_lowercase());
            }
        }
    }
    result
}

#[derive(Default)]
pub struct Cache {
    entries: HashMap<PathBuf, (u64, Option<SystemTime>, Option<Session>)>,
    codex_titles: db::TitleCache,
}

impl Cache {
    pub fn invalidate(&mut self) {
        self.entries.clear();
        self.codex_titles.invalidate();
    }

    pub fn invalidate_path(&mut self, path: &Path) {
        self.entries.remove(path);
    }

    pub fn invalidate_codex_titles(&mut self) {
        self.codex_titles.invalidate();
    }
}

pub fn scan(
    roots: &Roots,
    provider: Provider,
    cache: &mut Cache,
    overrides: &HashMap<String, (String, bool)>,
) -> Vec<Session> {
    let titles = if provider == Provider::Codex {
        db::titles_cached(roots, &mut cache.codex_titles)
    } else {
        HashMap::new()
    };
    let running = if provider == Provider::Claude {
        live(roots)
    } else {
        live_codex()
    };
    let paths: Vec<_> = roots
        .session_roots(provider)
        .iter()
        .flat_map(|r| storage::files(r))
        .filter(|p| {
            let name = p.file_name().unwrap_or_default().to_string_lossy();
            if provider == Provider::Claude {
                name.ends_with(".jsonl") && !name.starts_with("agent-") && name != "journal.jsonl"
            } else {
                name.ends_with(".jsonl")
                    || (name.ends_with(".jsonl.zst") && !p.with_extension("").exists())
            }
        })
        .collect();
    let seen_roots = roots.session_roots(provider);
    let seen_paths: HashSet<PathBuf> = paths.iter().cloned().collect();
    cache
        .entries
        .retain(|k, _| !seen_roots.iter().any(|r| k.starts_with(r)) || seen_paths.contains(k));

    let mut result = Vec::new();
    for path in paths {
        let Ok(st) = fs::metadata(&path) else {
            continue;
        };
        let key = (st.len(), st.modified().ok());
        let cached = cache
            .entries
            .get(&path)
            .filter(|e| e.0 == key.0 && e.1 == key.1);
        let meta = if let Some(e) = cached {
            e.2.clone()
        } else {
            match scan_file(&path, provider) {
                Ok(s) => {
                    cache
                        .entries
                        .insert(path.clone(), (key.0, key.1, s.clone()));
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
    let head = storage::head(path, 40)?;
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
