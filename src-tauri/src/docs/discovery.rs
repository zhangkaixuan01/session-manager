use crate::model::Result;
use serde::Serialize;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use super::MAX_PREVIEW_BYTES;

const LINK_BINARY_PROBE_LEN: usize = 512;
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
        let name = entry.file_name().to_string_lossy().into_owned();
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
    let trimmed = raw_dir.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let root = PathBuf::from(trimmed);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let mut collected = Vec::new();
    scan_dir_shallow(&root, &root, "", &mut collected);
    for sub in ["docs", "doc", ".claude"] {
        let sub_dir = root.join(sub);
        if sub_dir.is_dir() {
            scan_dir_shallow(&root, &sub_dir, sub, &mut collected);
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

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !matches!(
                    out.components().next_back(),
                    Some(Component::RootDir | Component::Prefix(_)) | None
                ) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn verify_text_file(candidate: &Path) -> Option<String> {
    if is_known_binary_extension(candidate) {
        return None;
    }
    let meta = fs::metadata(candidate).ok()?;
    if !meta.is_file() || meta.len() > MAX_PREVIEW_BYTES {
        return None;
    }
    if meta.len() > 0 {
        let mut f = File::open(candidate).ok()?;
        let mut probe = [0u8; LINK_BINARY_PROBE_LEN];
        let n = f.read(&mut probe).ok()?;
        if probe[..n].contains(&0) {
            return None;
        }
    }
    let cleaned = normalize_lexical_path(candidate);
    Some(cleaned.to_string_lossy().into_owned())
}

fn resolve_single_doc_link(base_dir: Option<&Path>, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 512
        || trimmed.contains("://") && !trimmed.starts_with("file://")
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }

    let unprefixed: String = if let Some(rest) = trimmed.strip_prefix("file:///") {
        if cfg!(windows)
            && rest.as_bytes().get(1) == Some(&b':')
            && rest.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        {
            rest.replace('/', "\\")
        } else {
            format!("/{rest}")
        }
    } else if trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        let home = dirs::home_dir()?;
        home.join(&trimmed[2..]).to_string_lossy().into_owned()
    } else {
        trimmed.to_owned()
    };

    let candidate_path = Path::new(&unprefixed);
    if candidate_path.is_absolute() {
        return verify_text_file(candidate_path);
    }

    let cwd = base_dir?;
    if let Some(found) = verify_text_file(&cwd.join(candidate_path)) {
        return Some(found);
    }
    // 兼容 git diff 输出中的 `a/src/...` 与 `b/src/...` 前缀
    if let Some(stripped) = unprefixed
        .strip_prefix("a/")
        .or_else(|| unprefixed.strip_prefix("b/"))
    {
        if !stripped.is_empty() {
            if let Some(found) = verify_text_file(&cwd.join(stripped)) {
                return Some(found);
            }
        }
    }
    None
}

/// 批量校验终端行内疑似文件路径是否对应真实存在的纯文本文件（用于终端 Ctrl+点击零误判打开）
pub fn resolve_doc_links(raw_cwd: &str, candidates: &[String]) -> Vec<Option<String>> {
    let base_dir = {
        let t = raw_cwd.trim();
        if t.is_empty() {
            None
        } else {
            let p = PathBuf::from(t);
            p.is_dir().then_some(p)
        }
    };
    candidates
        .iter()
        .take(MAX_LINK_CANDIDATES)
        .map(|c| resolve_single_doc_link(base_dir.as_deref(), c))
        .collect()
}
