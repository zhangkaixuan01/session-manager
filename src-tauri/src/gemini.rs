use crate::{
    model::{Preview, PreviewMessage, Provider, Result, Session},
    persistence::{checked_write, read_optional},
    storage::{self, Roots},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::BufReader,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use uuid::Uuid;

pub const SESSION_FILE_PREFIX: &str = "session-";
const PROJECT_ROOT_MARKER: &str = ".project_root";

pub fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn strip_win_verbatim(p: &Path) -> String {
    let raw = p.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_owned();
    }
    raw.into_owned()
}

/// Restore true filesystem casing on Windows when `ProjectRegistry` stored a lowercased path.
pub fn restore_display_dir(raw_dir: &str) -> String {
    let trimmed = raw_dir.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let p = Path::new(trimmed);
    if let Ok(canon) = fs::canonicalize(p) {
        return strip_win_verbatim(&canon);
    }
    trimmed.to_owned()
}

fn normalize_registry_path(project_path: &str) -> String {
    let raw = project_path.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.chars().all(|c| c == '/') {
        return "/".to_owned();
    }
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if cfg!(windows) {
        let mut norm = trimmed.replace('/', "\\").to_lowercase();
        if norm.len() == 2 && norm.as_bytes()[1] == b':' {
            norm.push('\\');
        }
        norm
    } else if trimmed.is_empty() {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub fn slugify_project_name(project_path: &str) -> String {
    let base = project_path
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("project");
    let mut slug = String::with_capacity(base.len());
    let mut prev_dash = false;
    for ch in base.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "project".to_owned()
    } else {
        slug
    }
}

/// Fast depth-2 traversal of `<gemini_root>/tmp/<bucket>/chats/session-*.{jsonl,json}`.
/// Skips `logs`, `checkpoints`, `memory`, `plans`, `bin`, and nested `chats/<subagent>/` directories.
/// Also skips `session-xxx.json` when migrated `session-xxx.jsonl` exists beside it.
pub fn chat_files(tmp_root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(buckets) = fs::read_dir(tmp_root) else {
        return out;
    };
    for bucket_entry in buckets.flatten() {
        let Ok(ft) = bucket_entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let chats_dir = bucket_entry.path().join("chats");
        let Ok(chats_meta) = fs::symlink_metadata(&chats_dir) else {
            continue;
        };
        if chats_meta.file_type().is_symlink() || !chats_meta.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&chats_dir) else {
            continue;
        };
        for file_entry in files.flatten() {
            let Ok(fft) = file_entry.file_type() else {
                continue;
            };
            if fft.is_symlink() || !fft.is_file() {
                continue;
            }
            let path = file_entry.path();
            let name = file_entry.file_name();
            let name_str = name.to_string_lossy();
            if !name_str.starts_with(SESSION_FILE_PREFIX) {
                continue;
            }
            if name_str.ends_with(".jsonl") {
                out.push(path);
            } else if name_str.ends_with(".json") {
                let migrated = PathBuf::from(format!("{}l", path.display()));
                if !migrated.is_file() {
                    out.push(path);
                }
            }
        }
    }
    out
}

/// verify helper ensuring `<path>` sits directly inside `<gemini_root>/tmp/<bucket>/chats/session-*.{jsonl,json}`.
pub fn is_valid_chat_file_layout(gemini_tmp_canon: &Path, canon_file: &Path) -> bool {
    let Some(file_name) = canon_file.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if !file_name.starts_with(SESSION_FILE_PREFIX)
        || !(file_name.ends_with(".jsonl") || file_name.ends_with(".json"))
    {
        return false;
    }
    let Some(chats_dir) = canon_file.parent() else {
        return false;
    };
    if chats_dir.file_name().and_then(|n| n.to_str()) != Some("chats") {
        return false;
    }
    let Some(bucket_dir) = chats_dir.parent() else {
        return false;
    };
    bucket_dir.parent() == Some(gemini_tmp_canon)
}

pub fn filename_matches_session_id(file_name: &str, session_id: &str) -> bool {
    let short: String = session_id.chars().take(8).collect();
    if short.is_empty() {
        return false;
    }
    file_name.starts_with(SESSION_FILE_PREFIX)
        && (file_name.ends_with(&format!("-{short}.jsonl"))
            || file_name.ends_with(&format!("-{short}.json")))
}

pub fn read_header_session_id(path: &Path) -> Result<Option<String>> {
    if path.extension().is_some_and(|e| e == "json") {
        let doc = read_legacy_json(path)?;
        return Ok(doc["sessionId"].as_str().map(str::to_owned));
    }
    let head = storage::head(path, 16)?;
    for v in &head {
        if let Some(sid) = v["sessionId"].as_str().filter(|s| !s.is_empty()) {
            return Ok(Some(sid.to_owned()));
        }
        if let Some(sid) = v["$set"]["sessionId"].as_str().filter(|s| !s.is_empty()) {
            return Ok(Some(sid.to_owned()));
        }
    }
    Ok(None)
}

/// 4-tier workspace directory resolver for `<gemini_root>/tmp/<bucket>/chats/session-*`.
pub struct ProjectResolver {
    gemini_root: PathBuf,
    slug_to_dir: HashMap<String, String>,
    hash_to_dir: HashMap<String, String>,
    bucket_cache: HashMap<String, Option<String>>,
}

impl ProjectResolver {
    pub fn load(roots: &Roots) -> Self {
        let mut slug_to_dir = HashMap::new();
        let registry_path = roots.gemini.join("projects.json");
        if let Ok(text) = fs::read_to_string(&registry_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(map) = v["projects"].as_object() {
                    for (dir, slug_val) in map {
                        if let Some(slug) = slug_val.as_str().filter(|s| !s.is_empty()) {
                            slug_to_dir.insert(slug.to_owned(), restore_display_dir(dir));
                        }
                    }
                }
            }
        }
        Self {
            gemini_root: roots.gemini.clone(),
            slug_to_dir,
            hash_to_dir: HashMap::new(),
            bucket_cache: HashMap::new(),
        }
    }

    pub fn seed_known_dirs<'a>(&mut self, dirs: impl IntoIterator<Item = &'a str>) {
        for dir in dirs {
            let trimmed = dir.trim();
            if trimmed.is_empty() {
                continue;
            }
            let display = restore_display_dir(trimmed);
            let slash = display.replace('\\', "/");
            self.hash_to_dir
                .insert(sha256_hex(trimmed), display.clone());
            self.hash_to_dir
                .insert(sha256_hex(&display), display.clone());
            self.hash_to_dir.insert(sha256_hex(&slash), display.clone());
            if cfg!(windows) {
                let lower = display.to_lowercase();
                let lower_slash = lower.replace('\\', "/");
                self.hash_to_dir.insert(sha256_hex(&lower), display.clone());
                self.hash_to_dir.insert(sha256_hex(&lower_slash), display);
            }
        }
    }

    pub fn resolve_for_file(
        &mut self,
        chat_file: &Path,
        record_cwd: Option<&str>,
        project_hash: Option<&str>,
    ) -> Option<String> {
        let bucket = chat_file
            .parent()
            .and_then(Path::parent)
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();

        // Tier 1 & 2: `.project_root` marker inside `<tmp>/<bucket>/` or `projects.json` slug map
        if !bucket.is_empty() {
            if let Some(cached) = self.bucket_cache.get(&bucket) {
                if cached.is_some() {
                    return cached.clone();
                }
            } else {
                let marker_path = self
                    .gemini_root
                    .join("tmp")
                    .join(&bucket)
                    .join(PROJECT_ROOT_MARKER);
                let resolved = fs::read_to_string(&marker_path)
                    .ok()
                    .map(|s| restore_display_dir(s.trim()))
                    .filter(|s| !s.is_empty())
                    .or_else(|| self.slug_to_dir.get(&bucket).cloned());
                self.bucket_cache.insert(bucket.clone(), resolved.clone());
                if resolved.is_some() {
                    return resolved;
                }
            }
        }

        // Tier 3: Explicit `<session_context>` workspace directory or `metadata.directories[0]`
        if let Some(dir) = record_cwd
            .map(restore_display_dir)
            .filter(|s| !s.is_empty())
        {
            return Some(dir);
        }

        // Tier 4: Legacy 64-hex SHA-256 project hash reverse lookup
        if let Some(h) = project_hash.filter(|s| s.len() == 64) {
            if let Some(dir) = self.hash_to_dir.get(h) {
                return Some(dir.clone());
            }
        }
        if bucket.len() == 64 {
            if let Some(dir) = self.hash_to_dir.get(&bucket) {
                return Some(dir.clone());
            }
        }
        None
    }
}

/// Ensure `<gemini_root>/tmp/<slug>/chats` exists and is registered in `projects.json` + `.project_root`,
/// matching upstream `ProjectRegistry` rules so `gemini --resume <uuid>` in `project_dir` discovers it cleanly.
pub fn ensure_project_chats_dir(
    gemini_root: &Path,
    project_dir: &str,
) -> Result<(PathBuf, String)> {
    static REGISTRY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = REGISTRY_LOCK
        .lock()
        .map_err(|_| "Gemini 项目登记表锁异常")?;
    let clean_dir = restore_display_dir(project_dir);
    if clean_dir.is_empty() {
        return Err("缺少目标项目目录，无法写入 Gemini 会话".into());
    }
    let norm_target = normalize_registry_path(&clean_dir);
    let tmp_root = gemini_root.join("tmp");
    let registry_path = gemini_root.join("projects.json");
    let original = read_optional(&registry_path)?;
    let mut registry: Value = match &original {
        None => json!({ "projects": {} }),
        Some(raw) => serde_json::from_slice(raw)
            .map_err(|e| format!("Gemini projects.json 解析失败，已保留原文件：{e}"))?,
    };
    let projects_map = registry
        .get_mut("projects")
        .and_then(Value::as_object_mut)
        .ok_or("Gemini projects.json 格式异常，已保留原文件")?;
    if projects_map
        .values()
        .any(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err("Gemini 项目映射格式异常，已保留原文件".into());
    }
    fs::create_dir_all(&tmp_root).map_err(|e| e.to_string())?;

    // 1. Check existing mapping in `projects.json`
    let mut chosen_slug: Option<String> = projects_map
        .iter()
        .find(|(k, _)| normalize_registry_path(k) == norm_target)
        .and_then(|(_, v)| v.as_str())
        .map(str::to_owned)
        .filter(|slug| {
            let marker = tmp_root.join(slug).join(PROJECT_ROOT_MARKER);
            !marker.is_file()
                || fs::read_to_string(&marker)
                    .ok()
                    .is_some_and(|owner| normalize_registry_path(&owner) == norm_target)
        });

    // 2. Scan existing `.project_root` markers on disk if not in `projects.json`
    if chosen_slug.is_none() {
        if let Ok(entries) = fs::read_dir(&tmp_root) {
            for entry in entries.flatten() {
                let p = entry.path();
                let marker = p.join(PROJECT_ROOT_MARKER);
                if marker.is_file() {
                    if let Ok(owner) = fs::read_to_string(&marker) {
                        if normalize_registry_path(&owner) == norm_target {
                            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                                chosen_slug = Some(name.to_owned());
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Allocate a new collision-free `[a-z0-9-]+` slug
    let slug = match chosen_slug {
        Some(s) => s,
        None => {
            let base_slug = slugify_project_name(&clean_dir);
            let used_slugs: HashSet<String> = projects_map
                .values()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let mut counter = 0usize;
            loop {
                let candidate = if counter == 0 {
                    base_slug.clone()
                } else {
                    format!("{base_slug}-{counter}")
                };
                counter += 1;
                if used_slugs.contains(&candidate) {
                    continue;
                }
                let marker = tmp_root.join(&candidate).join(PROJECT_ROOT_MARKER);
                if marker.exists() {
                    let same_owner = fs::read_to_string(&marker)
                        .ok()
                        .is_some_and(|owner| normalize_registry_path(&owner) == norm_target);
                    if !same_owner {
                        continue;
                    }
                }
                break candidate;
            }
        }
    };

    let bucket_dir = tmp_root.join(&slug);
    let chats_dir = bucket_dir.join("chats");
    fs::create_dir_all(&chats_dir).map_err(|e| e.to_string())?;

    let marker_path = bucket_dir.join(PROJECT_ROOT_MARKER);
    match read_optional(&marker_path)? {
        None => checked_write(&marker_path, norm_target.as_bytes(), None)?,
        Some(owner) if normalize_registry_path(&String::from_utf8_lossy(&owner)) == norm_target => {
        }
        Some(_) => return Err("Gemini 项目目录已被其他项目占用".into()),
    }

    if projects_map.get(&norm_target).and_then(Value::as_str) != Some(slug.as_str()) {
        projects_map.insert(norm_target, Value::String(slug));
        let pretty = serde_json::to_vec_pretty(&registry).map_err(|e| e.to_string())?;
        checked_write(&registry_path, &pretty, original.as_deref())?;
    }

    // `ChatRecordingService` hashes `context.config.getProjectRoot()` (`clean_dir`) via SHA-256
    let project_hash = sha256_hex(&clean_dir);
    Ok((chats_dir, project_hash))
}

#[derive(Debug, Clone)]
pub struct GeminiToolCall {
    pub id: String,
    pub name: String,
    pub args: Value,
    pub result_text: Option<String>,
    pub is_error: bool,
}

#[derive(Debug, Clone)]
pub struct GeminiToolOutput {
    pub id: String,
    pub text: String,
    pub is_error: bool,
}

#[derive(Debug, Clone)]
pub struct GeminiMessage {
    pub id: String,
    pub role: String, // "user" | "gemini" | "info" | "error" | "warning"
    pub timestamp: Option<i64>,
    pub text: String,
    pub image_count: usize,
    pub thought_count: usize,
    pub tool_calls: Vec<GeminiToolCall>,
    pub standalone_outputs: Vec<GeminiToolOutput>,
}

#[derive(Debug, Clone)]
pub struct LoadedGeminiConversation {
    pub session_id: String,
    pub project_hash: Option<String>,
    pub cwd: Option<String>,
    pub start_time: Option<i64>,
    pub last_updated: Option<i64>,
    pub custom_summary: Option<String>,
    pub kind: Option<String>,
    pub messages: Vec<GeminiMessage>,
}

pub fn extract_parts_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.to_owned();
    }
    let Some(arr) = content.as_array() else {
        if let Some(s) = content.get("text").and_then(Value::as_str) {
            return s.to_owned();
        }
        return String::new();
    };
    let mut out = String::new();
    for part in arr {
        if let Some(s) = part.as_str() {
            out.push_str(s);
        } else if part.get("thought") != Some(&Value::Bool(true)) {
            if let Some(t) = part.get("text").and_then(Value::as_str) {
                out.push_str(t);
            }
        }
    }
    out
}

pub fn extract_tool_result_text(result: &Value) -> Option<String> {
    if result.is_null() {
        return None;
    }
    if let Some(s) = result.as_str() {
        return Some(s.to_owned());
    }
    if let Some(arr) = result.as_array() {
        let mut chunks = Vec::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                chunks.push(s.to_owned());
            } else if let Some(t) = item.get("text").and_then(Value::as_str) {
                chunks.push(t.to_owned());
            } else if let Some(fr) = item.get("functionResponse") {
                let resp = &fr["response"];
                if let Some(out) = resp.get("output").and_then(Value::as_str) {
                    chunks.push(out.to_owned());
                } else if let Some(err) = resp.get("error").and_then(Value::as_str) {
                    chunks.push(err.to_owned());
                } else if !resp.is_null() {
                    chunks.push(resp.to_string());
                }
            }
        }
        if !chunks.is_empty() {
            return Some(chunks.join("\n"));
        }
    }
    if let Some(fr) = result.get("functionResponse") {
        let resp = &fr["response"];
        if let Some(out) = resp.get("output").and_then(Value::as_str) {
            return Some(out.to_owned());
        }
        if let Some(err) = resp.get("error").and_then(Value::as_str) {
            return Some(err.to_owned());
        }
        if !resp.is_null() {
            return Some(resp.to_string());
        }
    }
    Some(result.to_string())
}

pub fn is_internal_gemini_context(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("<session_context>") || t.starts_with("<hook_context>")
}

pub fn is_internal_gemini_slash_cmd(role: &str, text: &str) -> bool {
    if role != "user" {
        return false;
    }
    let t = text.trim();
    t.starts_with("/chat ") || t == "/resume" || t == "/quit" || t == "/exit"
}

fn count_media_and_thoughts(content: &Value) -> (usize, usize) {
    let Some(arr) = content.as_array() else {
        return (0, 0);
    };
    let mut images = 0usize;
    let mut thoughts = 0usize;
    for part in arr {
        if part.get("thought") == Some(&Value::Bool(true)) {
            thoughts += 1;
        }
        let inline_mime = part
            .get("inlineData")
            .and_then(|d| d.get("mimeType"))
            .and_then(Value::as_str);
        let file_mime = part
            .get("fileData")
            .and_then(|d| d.get("mimeType"))
            .and_then(Value::as_str);
        if inline_mime
            .or(file_mime)
            .is_some_and(|m| m.starts_with("image/"))
        {
            images += 1;
        }
    }
    (images, thoughts)
}

fn extract_workspace_from_context(text: &str) -> Option<String> {
    let trimmed = text.trim_start();
    if !trimmed.starts_with("<session_context>") {
        return None;
    }
    let marker = "**Workspace Directories:**";
    let idx = trimmed.find(marker)?;
    let after = &trimmed[idx + marker.len()..];
    for line in after.lines() {
        let clean = line.trim();
        if clean.is_empty() {
            continue;
        }
        if let Some(dir) = clean.strip_prefix("- ") {
            let d = dir.trim();
            if !d.is_empty() {
                return Some(d.to_owned());
            }
        }
        if clean.starts_with("- **") || clean.starts_with("</session_context>") {
            break;
        }
    }
    None
}

fn parse_tool_calls(v: &Value) -> Vec<GeminiToolCall> {
    let mut calls = Vec::new();
    if let Some(arr) = v.get("toolCalls").and_then(Value::as_array) {
        for tc in arr {
            let Some(name) = tc
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let id = tc
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
            let args = tc.get("args").cloned().unwrap_or_else(|| json!({}));
            let result_text = tc.get("result").and_then(extract_tool_result_text);
            let is_error = tc.get("status").and_then(Value::as_str) == Some("error")
                || tc
                    .get("result")
                    .and_then(|r| r.as_array())
                    .is_some_and(|items| {
                        items
                            .iter()
                            .any(|it| !it["functionResponse"]["response"]["error"].is_null())
                    });
            calls.push(GeminiToolCall {
                id,
                name: name.to_owned(),
                args,
                result_text,
                is_error,
            });
        }
    }
    if let Some(parts) = v.get("content").and_then(Value::as_array) {
        for part in parts {
            let Some(fc) = part.get("functionCall") else {
                continue;
            };
            let Some(name) = fc
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let id_opt = fc
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            if let Some(existing_id) = id_opt {
                if calls.iter().any(|c| c.id == existing_id) {
                    continue;
                }
            } else if calls.iter().any(|c| c.name == name) {
                continue;
            }
            let id = id_opt
                .map(str::to_owned)
                .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
            let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
            calls.push(GeminiToolCall {
                id,
                name: name.to_owned(),
                args,
                result_text: None,
                is_error: false,
            });
        }
    }
    calls
}

fn parse_standalone_outputs(v: &Value) -> Vec<GeminiToolOutput> {
    let mut outputs = Vec::new();
    let Some(parts) = v.get("content").and_then(Value::as_array) else {
        return outputs;
    };
    for part in parts {
        let Some(fr) = part.get("functionResponse") else {
            continue;
        };
        let id = fr
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| fr.get("name").and_then(Value::as_str))
            .filter(|s| !s.is_empty())
            .unwrap_or("tool_response")
            .to_owned();
        let resp = &fr["response"];
        let is_error = !resp["error"].is_null();
        if let Some(text) = extract_tool_result_text(part) {
            outputs.push(GeminiToolOutput { id, text, is_error });
        }
    }
    outputs
}

fn parse_message_record(v: &Value) -> Option<GeminiMessage> {
    let id = v.get("id")?.as_str()?.to_owned();
    if v.get("$patch").is_some() || v.get("sessionId").is_some() {
        return None;
    }
    let role = match v.get("type").and_then(Value::as_str)? {
        r @ ("user" | "gemini" | "info" | "error" | "warning") => r.to_owned(),
        _ => return None,
    };
    let display = v
        .get("displayContent")
        .map(extract_parts_text)
        .filter(|s| !s.trim().is_empty());
    let text = display.unwrap_or_else(|| extract_parts_text(&v["content"]));
    let (image_count, thought_count) = count_media_and_thoughts(&v["content"]);
    let timestamp = storage::timestamp(&v["timestamp"]);
    let tool_calls = parse_tool_calls(v);
    let standalone_outputs = if role == "user" {
        parse_standalone_outputs(v)
    } else {
        Vec::new()
    };
    Some(GeminiMessage {
        id,
        role,
        timestamp,
        text,
        image_count,
        thought_count,
        tool_calls,
        standalone_outputs,
    })
}

fn apply_message_patch(
    messages: &mut [GeminiMessage],
    index_by_id: &HashMap<String, usize>,
    patch: &Value,
) {
    let Some(id) = patch.get("id").and_then(Value::as_str) else {
        return;
    };
    let Some(&idx) = index_by_id.get(id) else {
        return;
    };
    let Some(msg) = messages.get_mut(idx) else {
        return;
    };
    if let Some(content) = patch.get("content") {
        msg.text = extract_parts_text(content);
        let (images, thoughts) = count_media_and_thoughts(content);
        msg.image_count = images;
        msg.thought_count = thoughts;
    }
    if let Some(tc_patches) = patch.get("toolCalls").and_then(Value::as_array) {
        for tcp in tc_patches {
            let Some(tc_id) = tcp.get("id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(existing) = msg.tool_calls.iter_mut().find(|c| c.id == tc_id) {
                if let Some(res) = tcp.get("result") {
                    existing.result_text = extract_tool_result_text(res);
                }
                if let Some(st) = tcp.get("status").and_then(Value::as_str) {
                    existing.is_error = st == "error";
                }
            }
        }
    }
}

fn rebuild_index(messages: &[GeminiMessage]) -> HashMap<String, usize> {
    messages
        .iter()
        .enumerate()
        .map(|(i, m)| (m.id.clone(), i))
        .collect()
}

pub fn read_legacy_json(path: &Path) -> Result<Value> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > storage::MAX_HISTORY {
        return Err("会话超过安全读取上限".into());
    }
    let file = File::open(path).map_err(|e| e.to_string())?;
    serde_json::from_reader(BufReader::new(file)).map_err(|e| e.to_string())
}

struct Accumulator {
    session_id: Option<String>,
    project_hash: Option<String>,
    cwd: Option<String>,
    start_time: Option<i64>,
    last_updated: Option<i64>,
    custom_summary: Option<String>,
    kind: Option<String>,
    messages: Vec<GeminiMessage>,
    index_by_id: HashMap<String, usize>,
}

impl Accumulator {
    fn new() -> Self {
        Self {
            session_id: None,
            project_hash: None,
            cwd: None,
            start_time: None,
            last_updated: None,
            custom_summary: None,
            kind: None,
            messages: Vec::new(),
            index_by_id: HashMap::new(),
        }
    }

    fn apply_meta_fields(&mut self, obj: &Value) {
        if let Some(sid) = obj
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.session_id = Some(sid.to_owned());
        }
        if let Some(ph) = obj
            .get("projectHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.project_hash = Some(ph.to_owned());
        }
        if let Some(ts) = storage::timestamp(&obj["startTime"]) {
            self.start_time = Some(ts);
        }
        if let Some(ts) = storage::timestamp(&obj["lastUpdated"]) {
            self.last_updated = Some(ts);
        }
        if let Some(k) = obj
            .get("kind")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.kind = Some(k.to_owned());
        }
        if let Some(sum) = obj.get("summary") {
            self.custom_summary = sum
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if self.cwd.is_none() {
            if let Some(dir) = obj
                .get("directories")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                self.cwd = Some(dir.to_owned());
            }
        }
    }

    fn push_or_replace_message(&mut self, msg: GeminiMessage) {
        if self.cwd.is_none() && msg.role == "user" {
            if let Some(dir) = extract_workspace_from_context(&msg.text) {
                self.cwd = Some(dir);
            }
        }
        if let Some(ts) = msg.timestamp {
            self.start_time = Some(self.start_time.map_or(ts, |prev| prev.min(ts)));
            self.last_updated = Some(self.last_updated.map_or(ts, |prev| prev.max(ts)));
        }
        if let Some(&idx) = self.index_by_id.get(&msg.id) {
            self.messages[idx] = msg;
        } else {
            let idx = self.messages.len();
            self.index_by_id.insert(msg.id.clone(), idx);
            self.messages.push(msg);
        }
    }

    fn process_record(&mut self, v: &Value) {
        // 1. `$rewindTo`
        if let Some(rewind_id) = v.get("$rewindTo").and_then(Value::as_str) {
            if let Some(&idx) = self.index_by_id.get(rewind_id) {
                self.messages.truncate(idx);
                self.index_by_id = rebuild_index(&self.messages);
            } else {
                self.messages.clear();
                self.index_by_id.clear();
            }
            return;
        }

        // 2. `$patch`
        if let Some(patch_obj) = v.get("$patch") {
            if patch_obj.get("id").and_then(Value::as_str).is_some() {
                apply_message_patch(&mut self.messages, &self.index_by_id, patch_obj);
            }
            if let Some(updates) = patch_obj.get("updates").and_then(Value::as_array) {
                for upd in updates {
                    apply_message_patch(&mut self.messages, &self.index_by_id, upd);
                }
            }
            if let Some(rem_ids) = patch_obj.get("removeIds").and_then(Value::as_array) {
                let to_remove: HashSet<&str> = rem_ids.iter().filter_map(Value::as_str).collect();
                if !to_remove.is_empty() {
                    self.messages.retain(|m| !to_remove.contains(m.id.as_str()));
                    self.index_by_id = rebuild_index(&self.messages);
                }
            }
            if let Some(order_ids) = patch_obj.get("orderIds").and_then(Value::as_array) {
                let requested: Vec<&str> = order_ids.iter().filter_map(Value::as_str).collect();
                if !requested.is_empty() {
                    let order_set: HashSet<&str> = requested.iter().copied().collect();
                    let mut prefix = Vec::with_capacity(self.messages.len());
                    let mut ordered_map = HashMap::new();
                    for m in self.messages.drain(..) {
                        if order_set.contains(m.id.as_str()) {
                            ordered_map.insert(m.id.clone(), m);
                        } else {
                            prefix.push(m);
                        }
                    }
                    for id in requested {
                        if let Some(m) = ordered_map.remove(id) {
                            prefix.push(m);
                        }
                    }
                    self.messages = prefix;
                    self.index_by_id = rebuild_index(&self.messages);
                }
            }
            return;
        }

        // 3. `$set`
        if let Some(set_obj) = v.get("$set") {
            self.apply_meta_fields(set_obj);
            if let Some(msgs) = set_obj.get("messages").and_then(Value::as_array) {
                self.messages.clear();
                self.index_by_id.clear();
                for m in msgs {
                    if let Some(parsed) = parse_message_record(m) {
                        self.push_or_replace_message(parsed);
                    }
                }
            }
            return;
        }

        // 4. `MessageRecord`
        if let Some(msg) = parse_message_record(v) {
            self.push_or_replace_message(msg);
            return;
        }

        // 5. `PartialMetadataRecord` / full `ConversationRecord`
        if v.get("sessionId").is_some() {
            self.apply_meta_fields(v);
            if let Some(msgs) = v.get("messages").and_then(Value::as_array) {
                for m in msgs {
                    if let Some(parsed) = parse_message_record(m) {
                        self.push_or_replace_message(parsed);
                    }
                }
            }
        }
    }

    fn finalize(self) -> Option<LoadedGeminiConversation> {
        let session_id = self.session_id?;
        if self.kind.as_deref() == Some("subagent") {
            return None;
        }
        Some(LoadedGeminiConversation {
            session_id,
            project_hash: self.project_hash,
            cwd: self.cwd,
            start_time: self.start_time,
            last_updated: self.last_updated,
            custom_summary: self.custom_summary,
            kind: self.kind,
            messages: self.messages,
        })
    }
}

/// Session identity read from the first records only, for hot paths (live detection, pane
/// auto-binding) that poll active sessions which may grow to tens of MB.
#[derive(Debug, Clone)]
pub struct GeminiHeaderMeta {
    pub session_id: String,
    pub project_hash: Option<String>,
    pub cwd: Option<String>,
    pub start_time: Option<i64>,
}

pub fn read_header_meta(path: &Path) -> Result<Option<GeminiHeaderMeta>> {
    let conv = if path.extension().is_some_and(|e| e == "json") {
        load_conversation(path)?
    } else {
        let mut acc = Accumulator::new();
        for v in &storage::head(path, 16)? {
            acc.process_record(v);
        }
        acc.finalize()
    };
    Ok(conv.map(|c| GeminiHeaderMeta {
        session_id: c.session_id,
        project_hash: c.project_hash,
        cwd: c.cwd,
        start_time: c.start_time,
    }))
}

pub fn load_conversation(path: &Path) -> Result<Option<LoadedGeminiConversation>> {
    load_records(path, false, &mut None)
}
pub fn load_records(
    path: &Path,
    strict: bool,
    warning: &mut Option<String>,
) -> Result<Option<LoadedGeminiConversation>> {
    if path.extension().is_some_and(|e| e == "json") {
        let doc = read_legacy_json(path)?;
        let mut acc = Accumulator::new();
        acc.process_record(&doc);
        return Ok(acc.finalize());
    }

    let mut records = storage::Records::open(path, strict)?;
    let mut acc = Accumulator::new();
    let mut parsed_any = false;
    while let Some(v) = records.next_record()? {
        parsed_any = true;
        acc.process_record(&v);
    }
    *warning = records.warning();
    if let Some(conv) = acc.finalize() {
        return Ok(Some(conv));
    }
    if !parsed_any {
        if let Ok(doc) = read_legacy_json(path) {
            let mut fallback = Accumulator::new();
            fallback.process_record(&doc);
            return Ok(fallback.finalize());
        }
    }
    Ok(None)
}

fn is_visible_user_or_gemini_msg(m: &GeminiMessage) -> bool {
    if m.role != "user" && m.role != "gemini" {
        return false;
    }
    let trimmed = m.text.trim();
    if is_internal_gemini_context(trimmed) || is_internal_gemini_slash_cmd(&m.role, trimmed) {
        return false;
    }
    !trimmed.is_empty() || !m.tool_calls.is_empty() || m.image_count > 0
}

fn mtime_ms(p: &Path) -> Option<i64> {
    fs::metadata(p)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|t| t.as_millis() as i64)
}

pub fn scan_file(path: &Path, resolver: &mut ProjectResolver) -> Result<Option<Session>> {
    let Some(conv) = load_conversation(path)? else {
        return Ok(None);
    };
    let has_content = conv.messages.iter().any(is_visible_user_or_gemini_msg);
    if !has_content {
        return Ok(None);
    }

    let first_user = conv
        .messages
        .iter()
        .find(|m| {
            m.role == "user"
                && !is_internal_gemini_context(&m.text)
                && !m.text.trim().is_empty()
                && !m.text.trim_start().starts_with('/')
                && !m.text.trim_start().starts_with('?')
        })
        .or_else(|| {
            conv.messages.iter().find(|m| {
                m.role == "user"
                    && !is_internal_gemini_context(&m.text)
                    && !m.text.trim().is_empty()
            })
        })
        .map(|m| m.text.trim().to_owned());

    let latest_summary = conv
        .messages
        .iter()
        .rev()
        .find(|m| {
            (m.role == "gemini" || m.role == "user")
                && !is_internal_gemini_context(&m.text)
                && !m.text.trim().is_empty()
        })
        .map(|m| m.text.trim().to_owned());

    let project_dir =
        resolver.resolve_for_file(path, conv.cwd.as_deref(), conv.project_hash.as_deref());

    let (title, title_source) = if let Some(custom) = conv.custom_summary {
        (Some(custom), "custom")
    } else if let Some(first) = first_user {
        (Some(first), "firstMessage")
    } else {
        let dir_base = project_dir.as_deref().map(|d| {
            d.trim_end_matches(['/', '\\'])
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(d)
                .to_owned()
        });
        (dir_base, "dir")
    };

    Ok(Some(Session {
        provider_id: Provider::Gemini,
        session_id: conv.session_id.clone(),
        title: title.map(|s| storage::truncate(&s, 160)),
        title_source: title_source.into(),
        summary: latest_summary.map(|s| storage::truncate(&s, 240)),
        project_dir,
        created_at: conv.start_time,
        last_active_at: conv.last_updated.or_else(|| mtime_ms(path)),
        source_path: path.to_string_lossy().into(),
        resume_command: Provider::Gemini.command(&conv.session_id),
        archived: false,
        running: false,
    }))
}

pub fn preview(path: &Path) -> Result<Preview> {
    dialog(path, false)
}
pub fn dialog(path: &Path, full: bool) -> Result<Preview> {
    const MAX_PREVIEW_MESSAGES: usize = 500;
    const MAX_PREVIEW_BYTES: usize = 1024 * 1024;

    let mut warning = None;
    let Some(conv) = load_records(path, false, &mut warning)? else {
        return Ok(Preview {
            warning,
            session_id: None,
            messages: Vec::new(),
            truncated: false,
        });
    };

    let mut out: std::collections::VecDeque<PreviewMessage> = std::collections::VecDeque::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;

    for m in conv.messages {
        if m.role != "user" && m.role != "gemini" {
            continue;
        }
        if is_internal_gemini_context(&m.text) || is_internal_gemini_slash_cmd(&m.role, &m.text) {
            continue;
        }
        let clean = m.text.trim();
        let img_count = if m.role == "user" { m.image_count } else { 0 };
        let mut body = match (!clean.is_empty(), img_count) {
            (true, 0) => clean.to_owned(),
            (true, 1) => format!("[图片附件]\n{clean}"),
            (true, n) => format!("[{n} 张图片附件]\n{clean}"),
            (false, 1) => "[图片附件]".to_owned(),
            (false, n) if n > 1 => format!("[{n} 张图片附件]"),
            _ => continue,
        };
        if !full && body.len() > MAX_PREVIEW_BYTES {
            let mut end = MAX_PREVIEW_BYTES;
            while !body.is_char_boundary(end) {
                end -= 1;
            }
            body.truncate(end);
            truncated = true;
        }
        let role = if m.role == "user" {
            "user"
        } else {
            "assistant"
        };
        total_bytes += body.len();
        out.push_back(PreviewMessage {
            role: role.into(),
            ts: m.timestamp,
            text: body,
        });

        while !full
            && (out.len() > MAX_PREVIEW_MESSAGES
                || (total_bytes > MAX_PREVIEW_BYTES && out.len() > 1))
        {
            if let Some(removed) = out.pop_front() {
                total_bytes = total_bytes.saturating_sub(removed.text.len());
                truncated = true;
            }
        }
    }

    Ok(Preview {
        messages: out.into(),
        warning,
        session_id: Some(conv.session_id),
        truncated,
    })
}

/// Rename a Gemini session natively:
/// - `.jsonl`: O(1) append `{"$set":{"summary": title, "lastUpdated": iso}}`
/// - `.json`: atomic update of top-level `"summary"` & `"lastUpdated"`
pub fn rename_file(path: &Path, title: &str) -> Result<()> {
    let now_iso = storage::iso(None);
    if path.extension().is_some_and(|e| e == "json") {
        if fs::metadata(path).map_err(|e| e.to_string())?.len() > storage::MAX_HISTORY {
            return Err("会话超过安全读取上限".into());
        }
        let original = fs::read(path).map_err(|e| e.to_string())?;
        let mut doc: Value = serde_json::from_slice(&original).map_err(|e| e.to_string())?;
        let Some(obj) = doc.as_object_mut() else {
            return Err("无效的 Gemini JSON 会话格式".into());
        };
        obj.insert("summary".into(), Value::String(title.to_owned()));
        obj.insert("lastUpdated".into(), Value::String(now_iso));
        let bytes = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
        return checked_write(path, &bytes, Some(&original));
    }
    storage::append(
        path,
        &json!({
            "$set": {
                "summary": title,
                "lastUpdated": now_iso,
            }
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::{normalize_registry_path, slugify_project_name};

    #[test]
    fn normalize_registry_path_preserves_roots() {
        assert_eq!(normalize_registry_path(""), "");
        assert_eq!(normalize_registry_path("   "), "");
        assert_eq!(normalize_registry_path("/"), "/");
        assert_eq!(normalize_registry_path("///"), "/");
        if cfg!(windows) {
            assert_eq!(normalize_registry_path("C:\\"), "c:\\");
            assert_eq!(normalize_registry_path("D:/"), "d:\\");
            assert_eq!(
                normalize_registry_path("D:/Codes/MyApp/"),
                "d:\\codes\\myapp"
            );
        }
        assert_eq!(slugify_project_name("/"), "project");
        assert_eq!(slugify_project_name("C:\\"), "c");
        assert_eq!(
            slugify_project_name("D:\\codes\\Session Manager"),
            "session-manager"
        );
    }
}
