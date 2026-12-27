use crate::model::Result;
use serde::Serialize;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use super::{looks_binary, BINARY_PROBE_LEN, MAX_PREVIEW_BYTES};

const MAX_PROJECT_DOCS: usize = 36;
const MAX_LINK_CANDIDATES: usize = 24;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocEntry {
    pub path: String,
    pub rel_name: String,
    pub size_bytes: u64,
}

fn is_lock_or_build_artifact(base_lower: &str) -> bool {
    matches!(
        base_lower,
        "package-lock.json"
            | "pnpm-lock.yaml"
            | "yarn.lock"
            | "bun.lock"
            | "bun.lockb"
            | "cargo.lock"
            | "poetry.lock"
            | "uv.lock"
            | "pipfile.lock"
            | "composer.lock"
            | "gemfile.lock"
            | "tsconfig.tsbuildinfo"
    )
}

fn doc_priority(rel_lower: &str) -> Option<u8> {
    let base = rel_lower.rsplit(['/', '\\']).next().unwrap_or(rel_lower);
    if is_lock_or_build_artifact(base) {
        return None;
    }
    match base {
        "claude.md" | "agents.md" | "gemini.md" => Some(0),
        "readme.md" | "readme.zh-cn.md" | "readme.txt" => Some(1),
        "todo.md" | "plan.md" | "spec.md" | "notes.md" | "changelog.md" => Some(2),
        _ => {
            let ext = base.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
            match ext {
                "md" | "markdown" | "mdx" | "txt" => Some(3),
                "toml" | "yaml" | "yml" | "json" | "ini" | "conf" => Some(4),
                _ if base.starts_with(".env") => Some(4),
                _ => None,
            }
        }
    }
}

fn scan_dir_shallow(
    root: &Path,
    dir: &Path,
    prefix: &str,
    out: &mut Vec<(u8, String, ProjectDocEntry)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            // A lossy replacement can resolve to another existing file.
            continue;
        };
        let rel = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        let rel_lower = rel.to_lowercase();
        let Some(prio) = doc_priority(&rel_lower) else {
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > MAX_PREVIEW_BYTES {
            continue;
        }
        let full_path = root.join(&rel);
        out.push((
            prio,
            rel_lower,
            ProjectDocEntry {
                path: full_path.to_string_lossy().into_owned(),
                rel_name: rel,
                size_bytes: meta.len(),
            },
        ));
    }
}

/// 快速列出当前终端目录下的常用文档与配置文件（仅扫根目录 + `docs/` + `doc/` + `.claude/` 一层，耗时 <1ms）
pub fn list_project_docs(raw_dir: &str) -> Result<Vec<ProjectDocEntry>> {
    if raw_dir.trim().is_empty() {
        return Ok(Vec::new());
    }
    let root = Path::new(raw_dir);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let mut collected = Vec::new();
    scan_dir_shallow(root, root, "", &mut collected);
    for sub in ["docs", "doc", ".claude"] {
        let sub_dir = root.join(sub);
        if sub_dir.is_dir() {
            scan_dir_shallow(root, &sub_dir, sub, &mut collected);
        }
    }
    collected.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    collected.truncate(MAX_PROJECT_DOCS);
    Ok(collected.into_iter().map(|(_, _, item)| item).collect())
}

fn is_known_binary_extension(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "icns"
            | "pdf"
            | "zip"
            | "gz"
            | "tgz"
            | "bz2"
            | "xz"
            | "zst"
            | "7z"
            | "rar"
            | "tar"
            | "exe"
            | "dll"
            | "so"
            | "dylib"
            | "pdb"
            | "lib"
            | "obj"
            | "o"
            | "a"
            | "wasm"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "eot"
            | "mp3"
            | "mp4"
            | "mov"
            | "avi"
            | "mkv"
            | "wav"
            | "ogg"
            | "flac"
            | "db"
            | "sqlite"
            | "sqlite3"
            | "pyc"
            | "class"
            | "jar"
            | "dmg"
            | "msi"
    )
}

fn verify_text_file(candidate: &Path) -> Option<String> {
    // Resolve .. *after* following any symlink in the previous component.
    // Verify precisely the object we return to the editor.
    let path = fs::canonicalize(candidate).ok()?;
    if is_known_binary_extension(&path) {
        return None;
    }
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_PREVIEW_BYTES {
        return None;
    }
    if meta.len() > 0 {
        let mut probe = Vec::with_capacity(BINARY_PROBE_LEN);
        File::open(&path)
            .ok()?
            .take(BINARY_PROBE_LEN as u64)
            .read_to_end(&mut probe)
            .ok()?;
        if looks_binary(&probe) {
            return None;
        }
    }
    path.into_os_string().into_string().ok()
}

fn local_file_uri(rest: &str) -> Option<PathBuf> {
    // Do not use URL path normalization here, since it collapses symlink/..
    // before the filesystem can apply its own semantics.
    if rest.starts_with(['/', '\\'])
        || rest.contains(['?', '#'])
        || rest.match_indices('%').any(|(i, _)| {
            !rest
                .as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|s| s.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return None;
    }
    let decoded = percent_encoding::percent_decode_str(rest)
        .decode_utf8()
        .ok()?;
    if decoded.chars().any(char::is_control) || decoded.starts_with(['/', '\\']) {
        return None;
    }
    let path = if cfg!(windows) {
        PathBuf::from(decoded.replace('/', "\\"))
    } else {
        PathBuf::from(format!("/{decoded}"))
    };
    path.is_absolute().then_some(path)
}

fn resolve_single_doc_link(base_dir: Option<&Path>, raw: &str) -> Option<String> {
    if raw.trim().is_empty() || raw.len() > 2048 || raw.chars().any(char::is_control) {
        return None;
    }
    if raw
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:///"))
    {
        return verify_text_file(&local_file_uri(&raw[8..])?);
    }
    if raw.contains("://") {
        return None;
    }
    if raw.starts_with("~/") || raw.starts_with("~\\") {
        return verify_text_file(&dirs::home_dir()?.join(&raw[2..]));
    }
    let candidate = Path::new(raw);
    if candidate.is_absolute() {
        return verify_text_file(candidate);
    }
    let cwd = base_dir?;
    let primary = cwd.join(candidate);
    if !matches!(fs::symlink_metadata(&primary), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    {
        return verify_text_file(&primary);
    }
    // git diff prefixes apply only when there is no literal source file.
    let stripped = raw.strip_prefix("a/").or_else(|| raw.strip_prefix("b/"))?;
    verify_text_file(&cwd.join(stripped))
}

/// 批量校验终端行内疑似文件路径是否对应真实存在的纯文本文件（用于终端 Ctrl+点击零误判打开）
pub fn resolve_doc_links(raw_cwd: &str, candidates: &[String]) -> Vec<Option<String>> {
    let base_dir = {
        if raw_cwd.trim().is_empty() {
            None
        } else {
            let p = PathBuf::from(raw_cwd);
            p.is_dir().then_some(p)
        }
    };
    candidates
        .iter()
        .take(MAX_LINK_CANDIDATES)
        .map(|c| resolve_single_doc_link(base_dir.as_deref(), c))
        .collect()
}
