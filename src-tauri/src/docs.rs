//! 离线文档读写、项目文档快选和工作区快照：
//! - 二进制文件（NUL 字节探测）友好拦截，防止乱码刷屏；
//! - 超大文件分级保护：2 MiB 内完整可编辑，2~8 MiB 只读头部预览，>8 MiB 提示外部打开；
//! - 非 UTF-8 编码文件自动降级为只读预览，防止保存时把 `\u{FFFD}` 写回磁盘破坏原文件；
//! - 保存时自动保留原文件的换行符风格（CRLF / LF）与 UTF-8 BOM 头，避免污染 Git diff；
//! - 在打开终端输出中的文件路径前检查目标是否为文本文件。

mod discovery;
#[cfg(test)]
mod tests;
mod workspace;

pub use discovery::{list_project_docs, resolve_doc_links, ProjectDocEntry};
pub use workspace::{
    flush_todos_io_barrier, read_todos, read_workspace, write_todos, write_workspace, TodoEntry,
};

use crate::model::Result;
use crate::persistence::checked_write;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

const MAX_EDITABLE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;
const BINARY_PROBE_LEN: usize = 8192;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocFilePayload {
    pub path: String,
    pub content: String,
    pub version: String,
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
    pub version: Option<String>,
}

fn mtime_millis(meta: &fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_millis()).ok())
}

fn first_nul(buf: &[u8]) -> Option<usize> {
    buf.iter().take(BINARY_PROBE_LEN).position(|b| *b == 0)
}

fn looks_binary(buf: &[u8]) -> bool {
    first_nul(buf).is_some()
}

fn detect_line_ending(text: &str) -> &'static str {
    let mut crlf = false;
    let mut lf = false;
    for line in text.split_inclusive('\n') {
        if line.ends_with("\r\n") {
            crlf = true;
        } else if line.ends_with('\n') {
            lf = true;
        }
    }
    match (crlf, lf) {
        (true, true) => "mixed",
        (true, false) => "crlf",
        _ => "lf",
    }
}

// Keep the original line endings on both sides of an insertion/deletion.
// In the edited region reuse available separators, defaulting new ones to LF.
fn restore_mixed(original: &str, edited: &str) -> String {
    let mut endings: Vec<bool> = original
        .split_inclusive('\n')
        .filter(|s| s.ends_with('\n'))
        .map(|s| s.ends_with("\r\n"))
        .collect();
    let count = edited.bytes().filter(|&b| b == b'\n').count();
    if count != endings.len() {
        let suffix = original
            .split('\n')
            .rev()
            .zip(edited.split('\n').rev())
            .take_while(|(a, b)| a.trim_end_matches('\r') == *b)
            .count()
            .saturating_sub(1)
            .min(count)
            .min(endings.len());
        let rest = endings.split_off(endings.len() - suffix);
        endings.resize(count - suffix, false);
        endings.extend(rest);
    }
    let mut result = String::with_capacity(edited.len());
    let mut segments = edited.split('\n');
    result.push_str(segments.next().unwrap_or_default());
    for (crlf, segment) in endings.into_iter().zip(segments) {
        result.push_str(if crlf { "\r\n" } else { "\n" });
        result.push_str(segment);
    }
    result
}

fn encode_doc(
    content: &str,
    ending: Option<&str>,
    bom: Option<bool>,
    original: Option<&[u8]>,
) -> String {
    let normalized = content.replace("\r\n", "\n");
    let mut body = match ending {
        Some("mixed") => restore_mixed(
            original
                .and_then(|raw| std::str::from_utf8(raw).ok())
                .unwrap_or_default(),
            &normalized,
        ),
        Some("crlf") => normalized.replace('\n', "\r\n"),
        None if cfg!(windows) => normalized.replace('\n', "\r\n"),
        _ => normalized,
    };
    // read_doc removes only the encoding signature. A second U+FEFF is user text.
    if bom == Some(true) {
        body.insert(0, '\u{feff}');
    }
    body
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
    if raw_path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let path = Path::new(raw_path);
    let meta = fs::metadata(path).map_err(|e| format!("无法读取文件：{e}"))?;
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
    let file = File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut raw = Vec::with_capacity(to_read);
    file.take(to_read as u64)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取文件内容失败：{e}"))?;

    if raw.len() != to_read {
        return Err("读取期间文件发生变化，请重试".into());
    }
    let version = format!("{:x}", Sha256::digest(&raw));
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
    let normalized = if line_ending != "lf" {
        without_bom.replace("\r\n", "\n")
    } else {
        without_bom.to_owned()
    };

    Ok(DocFilePayload {
        path: raw_path.to_owned(),
        content: normalized,
        version,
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
    stat_doc_checked(raw_path, false)
}

// Only focus/visibility changes need a content check. Keep regular polling metadata-only.
pub(crate) fn stat_doc_checked(raw_path: &str, check_version: bool) -> Result<DocFileStat> {
    if raw_path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    match fs::metadata(raw_path) {
        Ok(meta) if meta.is_file() => Ok(DocFileStat {
            exists: true,
            mtime_ms: mtime_millis(&meta),
            size_bytes: meta.len(),
            version: if check_version && meta.len() <= MAX_PREVIEW_BYTES {
                let mut digest = Sha256::new();
                let file = File::open(raw_path).map_err(|e| format!("无法核对文件：{e}"))?;
                std::io::copy(&mut file.take(MAX_EDITABLE_BYTES), &mut digest)
                    .map_err(|e| format!("无法核对文件：{e}"))?;
                Some(format!("{:x}", digest.finalize()))
            } else {
                None
            },
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(DocFileStat {
            exists: false,
            mtime_ms: None,
            size_bytes: 0,
            version: None,
        }),
        Err(e) => Err(format!("无法读取文件状态：{e}")),
        Ok(_) => Err("目标不是普通文件".into()),
    }
}

pub fn write_doc(
    raw_path: &str,
    content: &str,
    line_ending: Option<&str>,
    has_bom: Option<bool>,
    expected_version: Option<&str>,
    protected_paths: &[String],
) -> Result<DocFileStat> {
    write_doc_confirming(
        raw_path,
        content,
        line_ending,
        has_bom,
        expected_version,
        protected_paths,
        || false,
    )
}

#[cfg(unix)]
fn has_multiple_links(_path: &Path, meta: &fs::Metadata) -> Result<bool> {
    use std::os::unix::fs::MetadataExt;
    Ok(meta.nlink() > 1)
}

#[cfg(windows)]
fn has_multiple_links(path: &Path, _meta: &fs::Metadata) -> Result<bool> {
    let info = winapi_util::Handle::from_path_any(path)
        .and_then(winapi_util::file::information)
        .map_err(|e| format!("无法核对文件硬链接：{e}"))?;
    Ok(info.number_of_links() > 1)
}

pub(crate) fn write_doc_confirming(
    raw_path: &str,
    content: &str,
    line_ending: Option<&str>,
    has_bom: Option<bool>,
    expected_version: Option<&str>,
    protected_paths: &[String],
    confirm_split: impl FnOnce() -> bool,
) -> Result<DocFileStat> {
    static DOCUMENT_LOCK: Mutex<()> = Mutex::new(());
    let _guard = DOCUMENT_LOCK.lock().map_err(|_| "文档保存锁异常")?;
    if raw_path.trim().is_empty() {
        return Err("保存路径不能为空".into());
    }
    let path = Path::new(raw_path);
    if path.is_dir() {
        return Err("目标路径是一个文件夹，无法写入".into());
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.is_dir() {
            return Err("目标文件所在目录不存在".into());
        }
    }

    // 无基线只允许新建。不要用时间戳判断同一毫秒内的外部修改。
    let (original, linked) = if let Some(expected) = expected_version {
        let meta = fs::metadata(path).map_err(|e| format!("无法核对原文件，请另存为：{e}"))?;
        if !meta.is_file() || meta.len() > MAX_EDITABLE_BYTES {
            return Err("文件不可编辑，请另存为".into());
        }
        for other in protected_paths {
            match same_file::is_same_file(path, other) {
                Ok(true) => return Err("目标文件已在其他标签打开，请选择其他路径".into()),
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    return Err(format!("无法核对已打开的文件：{e}"));
                }
                _ => {}
            }
        }
        let raw = fs::read(path).map_err(|e| format!("无法核对原文件：{e}"))?;
        if looks_binary(&raw)
            || std::str::from_utf8(&raw).is_err()
            || format!("{:x}", Sha256::digest(&raw)) != expected
        {
            return Err("文件已被外部修改，请重新读取或另存为".into());
        }
        (Some(raw), has_multiple_links(path, &meta)?)
    } else {
        (None, false)
    };
    let with_bom = encode_doc(content, line_ending, has_bom, original.as_deref());
    if with_bom.len() as u64 > MAX_EDITABLE_BYTES {
        return Err("编码后超过 2 MiB，未写入文件。请缩小内容或导出完整副本".into());
    }
    if linked && !confirm_split() {
        return Err("已取消保存，硬链接仍保留。可右键标签另存为新文件。".into());
    }
    persist_doc(path, &with_bom, original.as_deref())
}

/// Explicit export can exceed the editor limit, but can never replace an existing file.
pub fn export_doc_copy(
    raw_path: &str,
    content: &str,
    line_ending: Option<&str>,
    has_bom: Option<bool>,
) -> Result<DocFileStat> {
    let body = encode_doc(content, line_ending, has_bom, None);
    persist_doc(Path::new(raw_path), &body, None)
}

fn persist_doc(path: &Path, with_bom: &str, original: Option<&[u8]>) -> Result<DocFileStat> {
    if let Some(at) = first_nul(with_bom.as_bytes()) {
        return Err(format!(
            "文件编码后的第 {} 字节是 NUL 空字符，未写入文件。请移除空字符后重试。",
            at + 1
        ));
    }
    checked_write(path, with_bom.as_bytes(), original)?;
    let meta = fs::metadata(path).map_err(|e| format!("读取保存后状态失败：{e}"))?;
    Ok(DocFileStat {
        exists: true,
        mtime_ms: mtime_millis(&meta),
        size_bytes: meta.len(),
        version: Some(format!("{:x}", Sha256::digest(with_bom.as_bytes()))),
    })
}
