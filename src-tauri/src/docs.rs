//! 轻量离线文档读写与项目文档快选（零额外依赖）：
//! - 二进制文件（NUL 字节探测）友好拦截，防止乱码刷屏；
//! - 超大文件分级保护：2 MiB 内完整可编辑，2~8 MiB 只读头部预览，>8 MiB 提示外部打开；
//! - 非 UTF-8 编码文件自动降级为只读预览，防止保存时把 `\u{FFFD}` 写回磁盘破坏原文件；
//! - 保存时自动保留原文件的换行符风格（CRLF / LF）与 UTF-8 BOM 头，避免污染 Git diff；
//! - 为终端输出中的文件路径提供亚毫秒级真实文件校验，保证 Ctrl+点击零误判。

use crate::model::Result;
use serde::Serialize;
use std::{
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_EDITABLE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;
const BINARY_PROBE_LEN: usize = 8192;
const LINK_BINARY_PROBE_LEN: usize = 512;
const MAX_PROJECT_DOCS: usize = 36;
const MAX_LINK_CANDIDATES: usize = 24;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocFilePayload {
    pub path: String,
    pub content: String,
    pub mtime_ms: Option<i64>,
    pub size_bytes: u64,
    pub read_only: bool,
    pub read_only_reason: Option<String>,
    pub truncated: bool,
    /// `"crlf"` 或 `"lf"`，写回时保持原文件换行风格
    pub line_ending: String,
    /// 原文件是否带有 UTF-8 BOM（`\u{feff}`），写回时原样保留
    pub has_bom: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocFileStat {
    pub exists: bool,
    pub mtime_ms: Option<i64>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocEntry {
    pub path: String,
    pub rel_name: String,
    pub size_bytes: u64,
}

fn mtime_millis(meta: &fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_millis()).ok())
}

fn looks_binary(buf: &[u8]) -> bool {
    let probe = &buf[..buf.len().min(BINARY_PROBE_LEN)];
    probe.contains(&0)
}

fn detect_line_ending(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "crlf"
    } else {
        "lf"
    }
}

fn trim_incomplete_utf8_tail(mut bytes: Vec<u8>) -> Vec<u8> {
    if std::str::from_utf8(&bytes).is_ok() {
        return bytes;
    }
    // 截断处若恰好切在 UTF-8 多字节字符中间（最多末尾 3 字节），裁掉残缺尾巴
    for _ in 0..3 {
        if bytes.is_empty() {
            break;
        }
        bytes.pop();
        if std::str::from_utf8(&bytes).is_ok() {
            return bytes;
        }
    }
    bytes
}

pub fn read_doc(raw_path: &str) -> Result<DocFilePayload> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".into());
    }
    let path = PathBuf::from(trimmed);
    let meta = fs::metadata(&path).map_err(|e| format!("无法读取文件：{e}"))?;
    if meta.is_dir() {
        return Err("不支持直接打开文件夹，请选择具体文本文件".into());
    }
    if !meta.is_file() {
        return Err("目标路径不是普通文件".into());
    }
    let size_bytes = meta.len();
    if size_bytes > MAX_PREVIEW_BYTES {
        return Err(format!(
            "文件体积较大（{:.1} MB），为保持轻量流畅，建议用系统外部编辑器打开",
            size_bytes as f64 / (1024.0 * 1024.0)
        ));
    }

    let truncated = size_bytes > MAX_EDITABLE_BYTES;
    let to_read = size_bytes.min(MAX_EDITABLE_BYTES) as usize;
    let file = File::open(&path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut raw = Vec::with_capacity(to_read);
    file.take(to_read as u64)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取文件内容失败：{e}"))?;

    if looks_binary(&raw) {
        return Err("暂不支持二进制文件（如图片、PDF 或压缩包），请选择纯文本文档".into());
    }
    if truncated {
        raw = trim_incomplete_utf8_tail(raw);
    }

    let mut read_only = truncated;
    let mut read_only_reason = if truncated {
        Some("文件超过 2 MB，当前为只读截取预览".to_string())
    } else {
        None
    };

    let decoded = match String::from_utf8(raw) {
        Ok(s) => s,
        Err(err) => {
            read_only = true;
            read_only_reason = Some("非 UTF-8 编码文件，当前为只读预览（防止保存覆盖乱码）".into());
            String::from_utf8_lossy(&err.into_bytes()).into_owned()
        }
    };

    let has_bom = decoded.starts_with('\u{feff}');
    let without_bom = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    let line_ending = detect_line_ending(without_bom).to_string();
    // 浏览器 textarea 内部统一使用 `\n`，读取时归一为 `\n`，写回时按 `line_ending` 与 `has_bom` 还原
    let normalized = if line_ending == "crlf" {
        without_bom.replace("\r\n", "\n")
    } else {
        without_bom.to_owned()
    };

    Ok(DocFilePayload {
        path: path.to_string_lossy().into_owned(),
        content: normalized,
        mtime_ms: mtime_millis(&meta),
        size_bytes,
        read_only,
        read_only_reason,
        truncated,
        line_ending,
        has_bom,
    })
}

pub fn stat_doc(raw_path: &str) -> Result<DocFileStat> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Ok(DocFileStat {
            exists: false,
            mtime_ms: None,
            size_bytes: 0,
        });
    }
    match fs::metadata(trimmed) {
        Ok(meta) if meta.is_file() => Ok(DocFileStat {
            exists: true,
            mtime_ms: mtime_millis(&meta),
            size_bytes: meta.len(),
        }),
        _ => Ok(DocFileStat {
            exists: false,
            mtime_ms: None,
            size_bytes: 0,
        }),
    }
}

pub fn write_doc(
    raw_path: &str,
    content: &str,
    line_ending: Option<&str>,
    has_bom: Option<bool>,
) -> Result<DocFileStat> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("保存路径不能为空".into());
    }
    let path = PathBuf::from(trimmed);
    if path.is_dir() {
        return Err("目标路径是一个文件夹，无法写入".into());
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.is_dir() {
            return Err("目标文件所在目录不存在".into());
        }
    }

    let lf_normalized = content.replace("\r\n", "\n");
    let use_crlf = match line_ending {
        Some("crlf") => true,
        Some("lf") => false,
        _ => cfg!(windows),
    };
    let body = if use_crlf {
        lf_normalized.replace('\n', "\r\n")
    } else {
        lf_normalized
    };
    let with_bom = if has_bom == Some(true) && !body.starts_with('\u{feff}') {
        let mut s = String::with_capacity(3 + body.len());
        s.push('\u{feff}');
        s.push_str(&body);
        s
    } else {
        body
    };

    fs::write(&path, with_bom.as_bytes()).map_err(|e| format!("保存文件失败：{e}"))?;
    let meta = fs::metadata(&path).map_err(|e| format!("读取保存后状态失败：{e}"))?;
    Ok(DocFileStat {
        exists: true,
        mtime_ms: mtime_millis(&meta),
        size_bytes: meta.len(),
    })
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

#[cfg(test)]
mod tests {
    use super::{list_project_docs, read_doc, resolve_doc_links, stat_doc, write_doc};
    use std::fs;

    #[test]
    fn read_and_write_doc_preserves_line_endings_bom_and_rejects_binary() {
        let dir = tempfile::tempdir().unwrap();
        let crlf_file = dir.path().join("notes.md");
        fs::write(&crlf_file, "\u{feff}# 标题\r\n第一行\r\n").unwrap();

        let loaded = read_doc(&crlf_file.to_string_lossy()).unwrap();
        assert_eq!(loaded.line_ending, "crlf");
        assert!(loaded.has_bom);
        assert_eq!(loaded.content, "# 标题\n第一行\n");
        assert!(!loaded.read_only);

        let st = write_doc(
            &crlf_file.to_string_lossy(),
            "# 标题\n第二行\n",
            Some(&loaded.line_ending),
            Some(loaded.has_bom),
        )
        .unwrap();
        assert!(st.exists);
        let raw_bytes = fs::read(&crlf_file).unwrap();
        assert_eq!(raw_bytes, "\u{feff}# 标题\r\n第二行\r\n".as_bytes());

        let stat_after = stat_doc(&crlf_file.to_string_lossy()).unwrap();
        assert!(stat_after.exists);
        assert_eq!(stat_after.size_bytes, raw_bytes.len() as u64);

        let bin_file = dir.path().join("image.png");
        fs::write(&bin_file, [0x89, b'P', b'N', b'G', 0x00, 0x01]).unwrap();
        let err = read_doc(&bin_file.to_string_lossy()).unwrap_err();
        assert!(err.contains("二进制"));
    }

    #[test]
    fn non_utf8_file_opens_read_only_without_error() {
        let dir = tempfile::tempdir().unwrap();
        let gbk_like = dir.path().join("legacy.txt");
        fs::write(&gbk_like, [0xc4, 0xe3, 0xba, 0xc3, b'\n']).unwrap();

        let loaded = read_doc(&gbk_like.to_string_lossy()).unwrap();
        assert!(loaded.read_only);
        assert!(loaded
            .read_only_reason
            .as_deref()
            .unwrap_or("")
            .contains("非 UTF-8"));
    }

    #[test]
    fn list_project_docs_prioritizes_agent_and_readme_and_skips_all_lockfiles() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("package.json"), "{}").unwrap();
        fs::write(dir.path().join("package-lock.json"), "{}").unwrap();
        fs::write(dir.path().join("Cargo.lock"), "# lock").unwrap();
        fs::write(dir.path().join("yarn.lock"), "# lock").unwrap();
        fs::write(dir.path().join("README.md"), "# Demo").unwrap();
        fs::write(dir.path().join("CLAUDE.md"), "# Guide").unwrap();
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        fs::write(dir.path().join("docs").join("arch.md"), "# Arch").unwrap();

        let docs = list_project_docs(&dir.path().to_string_lossy()).unwrap();
        let names: Vec<&str> = docs.iter().map(|d| d.rel_name.as_str()).collect();
        assert_eq!(names.first().copied(), Some("CLAUDE.md"));
        assert_eq!(names.get(1).copied(), Some("README.md"));
        assert!(names.contains(&"docs/arch.md"));
        assert!(!names.contains(&"package-lock.json"));
        assert!(!names.contains(&"Cargo.lock"));
        assert!(!names.contains(&"yarn.lock"));
    }

    #[test]
    fn resolve_doc_links_strictly_matches_real_text_files_without_false_positives() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        let plan = dir.path().join("docs").join("plan.md");
        fs::write(&plan, "# Plan").unwrap();
        let img = dir.path().join("logo.png");
        fs::write(&img, [0x89, b'P', b'N', b'G', 0x00]).unwrap();

        let cwd = dir.path().to_string_lossy().into_owned();
        let candidates = vec![
            "docs/plan.md".to_string(),
            "b/docs/plan.md".to_string(),
            "origin/main".to_string(),
            "v0.5.2".to_string(),
            "https://example.com/docs/plan.md".to_string(),
            "logo.png".to_string(),
        ];
        let resolved = resolve_doc_links(&cwd, &candidates);
        assert!(resolved[0].as_deref().unwrap_or("").ends_with("plan.md"));
        assert_eq!(resolved[0], resolved[1]);
        assert_eq!(resolved[2], None);
        assert_eq!(resolved[3], None);
        assert_eq!(resolved[4], None);
        assert_eq!(resolved[5], None);
    }
}
