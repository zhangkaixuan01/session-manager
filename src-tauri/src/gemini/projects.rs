use super::read_legacy_json;
use crate::model::Result;
use crate::persistence::{checked_write, read_optional};
use crate::storage::{self, Roots};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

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
    if raw_dir.trim().is_empty() {
        return String::new();
    }
    let p = Path::new(raw_dir);
    if let Ok(canon) = fs::canonicalize(p) {
        return strip_win_verbatim(&canon);
    }
    raw_dir.to_owned()
}

fn normalize_registry_path(project_path: &str) -> String {
    let raw = project_path.trim_end_matches(['\r', '\n']);
    if raw.trim().is_empty() {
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
    chat_files_checked(tmp_root, &mut storage::ScanIssues::default())
}

pub(crate) fn chat_files_checked(
    tmp_root: &Path,
    issues: &mut storage::ScanIssues,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for (bucket, kind) in issues.entries(tmp_root) {
        if issues.stopped() {
            break;
        }
        if !kind.is_dir() {
            continue;
        }
        let chats_dir = bucket.join("chats");
        match fs::symlink_metadata(&chats_dir) {
            Ok(meta) if meta.is_dir() => (),
            Ok(meta) if meta.is_symlink() => continue,
            Ok(_) => {
                issues.record(&chats_dir, "不是目录");
                continue;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                issues.record(&chats_dir, e);
                continue;
            }
        }
        for (path, kind) in issues.entries(&chats_dir) {
            if issues.stopped() {
                break;
            }
            if !kind.is_file() {
                continue;
            }
            let name_str = path.file_name().unwrap_or_default().to_string_lossy();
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
            if dir.trim().is_empty() {
                continue;
            }
            let display = restore_display_dir(dir);
            let slash = display.replace('\\', "/");
            self.hash_to_dir.insert(sha256_hex(dir), display.clone());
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
                    .map(|s| restore_display_dir(s.trim_end_matches(['\r', '\n'])))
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
    register_chat(gemini_root, project_dir, None)
}

pub(crate) fn write_project_chat(
    gemini_root: &Path,
    project_dir: &str,
    id: &str,
    lines: &mut [Value],
) -> Result<PathBuf> {
    register_chat(gemini_root, project_dir, Some((id, lines))).map(|(file, _)| file)
}

fn chat_path(chats: &Path, id: &str) -> PathBuf {
    let timestamp = chrono::Utc::now().format("%Y-%m-%dT%H-%M").to_string();
    let suffix: String = id.chars().take(8).collect();
    let mut file = chats.join(format!("session-{timestamp}-{suffix}.jsonl"));
    let mut collision = 1;
    while file.exists() {
        file = chats.join(format!("session-{timestamp}-{collision}-{suffix}.jsonl"));
        collision += 1;
    }
    file
}

fn register_chat(
    gemini_root: &Path,
    project_dir: &str,
    chat: Option<(&str, &mut [Value])>,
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
    if projects_map.values().any(|v| {
        v.as_str().is_none_or(|s| {
            s.trim().is_empty() || s.contains(['/', '\\']) || Path::new(s).file_name().is_none()
        })
    }) {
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
    let marker_path = bucket_dir.join(PROJECT_ROOT_MARKER);
    let existing_marker = read_optional(&marker_path)?;
    if existing_marker.as_ref().is_some_and(|owner| {
        normalize_registry_path(&String::from_utf8_lossy(owner)) != norm_target
    }) {
        return Err("Gemini 项目目录已被其他项目占用".into());
    }
    let update = if projects_map.get(&norm_target).and_then(Value::as_str) != Some(slug.as_str()) {
        projects_map.insert(norm_target.clone(), Value::String(slug));
        Some(serde_json::to_vec_pretty(&registry).map_err(|e| e.to_string())?)
    } else {
        None
    };
    let project_hash = sha256_hex(&clean_dir);
    let created_bucket = !bucket_dir.exists();
    let created_chats = !chats_dir.exists();
    let mut created_marker = false;
    let mut created_file = None;
    let result = (|| {
        fs::create_dir_all(&chats_dir).map_err(|e| e.to_string())?;
        if let Some((id, lines)) = chat {
            lines.first_mut().ok_or("缺少 Gemini 会话头")?["projectHash"] = json!(project_hash);
            let path = chat_path(&chats_dir, id);
            // write_new verifies the complete staged file before exposing it.
            // Nothing is registered until this succeeds.
            storage::write_new(&path, lines)?;
            created_file = Some((path, lines));
        }
        if existing_marker.is_none() {
            checked_write(&marker_path, norm_target.as_bytes(), None)?;
            created_marker = true;
        }
        if let Some(bytes) = update {
            checked_write(&registry_path, &bytes, original.as_deref())?;
        }
        Ok(())
    })();
    if let Err(err) = result {
        // Never remove a pre-existing marker, a concurrently modified chat,
        // or a directory another process has since populated.
        let mut cleanup_failed = false;
        if let Some((path, lines)) = created_file {
            cleanup_failed = !storage::strict_history(&path).is_ok_and(|rows| rows == lines)
                || fs::remove_file(&path).is_err();
        }
        if created_marker
            && !cleanup_failed
            && fs::read(&marker_path).is_ok_and(|data| data == norm_target.as_bytes())
        {
            cleanup_failed = fs::remove_file(&marker_path).is_err();
        }
        if created_chats {
            let _ = fs::remove_dir(&chats_dir);
        }
        if created_bucket {
            let _ = fs::remove_dir(&bucket_dir);
        }
        if cleanup_failed {
            return Err(format!(
                "{err}。无法安全清理新建副本，请检查 {}",
                chats_dir.display()
            ));
        }
        return Err(err);
    }
    Ok((
        created_file.map_or(chats_dir, |(file, _)| file),
        project_hash,
    ))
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
