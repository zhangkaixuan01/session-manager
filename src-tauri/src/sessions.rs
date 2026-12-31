mod cache;
mod dialog;
mod live;
mod scan;
mod search;
mod visibility;

pub use cache::{content_revision, Cache};
pub use dialog::{dialog, preview};
pub(crate) use dialog::{latest_turn, preview_page, with_gemini, write_transcript, PageRequest};
pub use live::{
    ambiguous_use, invalidate_process_snapshot, live, live_by_pid, live_by_pid_with_system,
    live_codex, live_gemini, recent_codex_files,
};
pub(crate) use scan::scan_checked;
pub use scan::{scan, scan_with_known_dirs};
pub(crate) use search::{cancel_search, search_with_token, start_search, SearchSlot};
pub use search::{search_contents, search_filtered, SearchResults};
pub(crate) use visibility::conversion_records;

use crate::db;
use crate::model::Provider;
use crate::storage::{self, Roots};
use regex::Regex;
use scan::scan_file;
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

static UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
        .expect("valid uuid regex")
});

pub(crate) fn session_file_id(path: &Path) -> Option<&str> {
    UUID_RE
        .find(path.file_name()?.to_str()?)
        .map(|id| id.as_str())
}

pub(crate) static REMINDER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<system-reminder>.*?</system-reminder>").expect("valid reminder regex")
});

pub(crate) fn is_codex_tool_item(kind: &str) -> bool {
    matches!(
        kind,
        "function_call"
            | "function_call_output"
            | "custom_tool_call"
            | "custom_tool_call_output"
            | "web_search_call"
            | "local_shell_call"
            | "image_generation_call"
            | "tool_search_call"
            | "tool_search_output"
    )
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
                            std::iter::once(inline)
                                .chain(lines[i + 1..].iter().copied())
                                .collect::<Vec<_>>()
                                .join("\n")
                        };
                        return (!result.is_empty()).then_some(result);
                    }
                }
                return None;
            }
        }
        Provider::Gemini => {
            if crate::gemini::is_internal_gemini_context(s) {
                return None;
            }
        }
    }
    Some(s.into())
}

// Only clean display metadata. Transcript previews, matching and conversion
// must keep the exact prompt submitted to the native terminal.
const IMAGE_START: &str = "请查看本机图片「";
const IMAGE_END: &str = "」。如果无法读取，请说明原因，不要猜测图片内容。";
static IMAGE_FILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[\\/])sm-feishu-[A-Za-z0-9]{24}\.(?:png|jpg)(?-u:\b)")
        .expect("valid temporary image regex")
});

fn has_image_path(s: &str) -> bool {
    (s.contains("sm-feishu-") && IMAGE_FILE.is_match(s))
        || s.split_once(IMAGE_START).is_some_and(|(_, path)| {
            path.starts_with(['/', '\\']) || matches!(path.as_bytes(), [_, b':', b'/' | b'\\', ..])
        })
}

// Never give a rename field a clipped or reflowed copy of a saved title.
// Keep the same privacy boundary as list metadata for image directives.
pub(crate) fn editable_title(s: &str) -> Option<String> {
    (s.len() <= 512 && !s.chars().any(char::is_control) && !has_image_path(s)).then(|| s.to_owned())
}

pub(crate) fn session_excerpt(s: &str, max: usize) -> String {
    if !has_image_path(s) {
        return storage::truncate(s, max);
    }
    // The directive may precede or follow the caption. An index or CLI
    // title may already be clipped in the middle of the temporary directory.
    if let Some((before, rest)) = s.split_once(IMAGE_START) {
        let after = rest.split_once(IMAGE_END).map_or("", |(_, tail)| tail);
        let caption = format!("{before} {after}");
        if !caption.trim().is_empty() && !has_image_path(&caption) {
            return storage::truncate(&caption, max);
        }
    }
    "图片任务".into()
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

/// Resolve a session's saved custom or auto title (if any) for auto-detected panes.
pub fn resolve_saved_title(
    roots: &Roots,
    provider: Provider,
    session_id: &str,
    path: &Path,
) -> Option<String> {
    if provider == Provider::Codex {
        let titles = db::titles(roots);
        return titles
            .get(session_id)
            .map(|t| editable_title(t).unwrap_or_else(|| session_excerpt(t, 160)))
            .filter(|s| !s.is_empty());
    }
    if provider == Provider::Gemini {
        let mut resolver = crate::gemini::ProjectResolver::load(roots);
        let s = crate::gemini::scan_file(path, &mut resolver).ok()??;
        return (s.title_source == "custom")
            .then_some(s.editable_title.or(s.title))
            .flatten();
    }
    let Ok(meta) = scan_file(path, Provider::Claude) else {
        return None;
    };
    let s = meta?;
    if s.title_source == "custom" || s.title_source == "auto" {
        s.editable_title.or(s.title)
    } else {
        None
    }
}
