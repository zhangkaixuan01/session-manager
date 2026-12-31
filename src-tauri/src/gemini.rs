pub(crate) use records::Accumulator;
mod legacy;
mod messages;
mod projects;
mod records;

pub use messages::{
    extract_parts_text, extract_tool_result_text, is_internal_gemini_context,
    is_internal_gemini_slash_cmd, GeminiMessage, GeminiToolCall, GeminiToolOutput,
    LoadedGeminiConversation,
};
pub use projects::{
    chat_files, ensure_project_chats_dir, filename_matches_session_id, is_valid_chat_file_layout,
    read_header_session_id, restore_display_dir, sha256_hex, slugify_project_name, ProjectResolver,
    SESSION_FILE_PREFIX,
};
pub(crate) use projects::{chat_files_checked, write_project_chat};
pub(crate) use records::load_for_copy;
pub use records::{
    load_conversation, load_records, read_header_meta, read_legacy_json, GeminiHeaderMeta,
};

use crate::model::{Preview, Provider, Result, Session};
use crate::persistence::checked_write;
use crate::sessions::{editable_title, session_excerpt};
use crate::storage;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

pub(crate) fn is_visible_user_or_gemini_msg(m: &GeminiMessage) -> bool {
    if m.role != "user" && m.role != "gemini" {
        return false;
    }
    let trimmed = m.text.trim();
    if is_internal_gemini_context(trimmed) || is_internal_gemini_slash_cmd(&m.role, trimmed) {
        return false;
    }
    !trimmed.is_empty() || m.has_tools || m.image_count > 0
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
    scan_with_location(path, resolver, &mut ProjectLocation::default(), &mut None)
}

#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct ProjectLocation {
    pub cwd: Option<String>,
    pub project_hash: Option<String>,
}

pub(crate) fn scan_with_location(
    path: &Path,
    resolver: &mut ProjectResolver,
    location: &mut ProjectLocation,
    warning: &mut Option<String>,
) -> Result<Option<Session>> {
    crate::sessions::with_gemini(path, |conv, reason| {
        *warning = reason;
        let Some(session_id) = conv
            .session_id
            .as_ref()
            .filter(|_| conv.kind.as_deref() != Some("subagent"))
        else {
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
                is_visible_user_or_gemini_msg(m) && (!m.text.trim().is_empty() || m.image_count > 0)
            })
            .map(|m| {
                if m.text.trim().is_empty() {
                    "[图片附件]".to_owned()
                } else {
                    m.text.trim().to_owned()
                }
            });

        location.cwd.clone_from(&conv.cwd);
        location.project_hash.clone_from(&conv.project_hash);
        let project_dir = resolver.resolve_for_file(
            path,
            location.cwd.as_deref(),
            location.project_hash.as_deref(),
        );

        let (title, title_source) = if let Some(custom) = conv.custom_summary.clone() {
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
            session_id: session_id.clone(),
            editable_title: title
                .as_deref()
                .filter(|_| title_source == "custom")
                .and_then(editable_title),
            content_revision: String::new(),
            title: title.map(|s| session_excerpt(&s, 160)),
            title_source: title_source.into(),
            summary: latest_summary.map(|s| session_excerpt(&s, 240)),
            project_dir,
            created_at: conv.start_time,
            last_active_at: conv.last_updated.or_else(|| mtime_ms(path)),
            source_path: path.to_string_lossy().into(),
            resume_command: Provider::Gemini.command(session_id),
            archived: false,
            running: false,
            possibly_running: false,
        }))
    })
}

pub fn preview(path: &Path) -> Result<Preview> {
    dialog(path, false)
}

pub fn dialog(path: &Path, full: bool) -> Result<Preview> {
    crate::sessions::dialog(path, Provider::Gemini, full)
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
        if bytes.len() as u64 > storage::MAX_HISTORY {
            return Err("改名后会话将超过 64 MiB 读取上限，未修改文件".into());
        }
        return checked_write(path, &bytes, Some(&original));
    }
    storage::append_limited(
        path,
        &json!({
            "$set": {
                "summary": title,
                "lastUpdated": now_iso,
            }
        }),
        storage::MAX_HISTORY,
    )
}
