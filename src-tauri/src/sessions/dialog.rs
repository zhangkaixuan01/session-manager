use super::visibility::{Branch, ClaudeLineage, CodexTimeline};
use super::{candidate, text, REMINDER_RE};
use crate::model::{Preview, PreviewMessage, Provider, Result};
use crate::remote_reply::{bounded_reply, REPLY_BYTES};
use crate::storage;
use serde_json::Value;
use std::collections::VecDeque;
use std::path::Path;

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
    dialog(path, provider, false)
}

pub fn dialog(path: &Path, provider: Provider, full: bool) -> Result<Preview> {
    dialog_checked(path, provider, full, &|| Ok(()), false)
}

pub(crate) fn dialog_checked(
    path: &Path,
    provider: Provider,
    full: bool,
    check: &dyn Fn() -> Result<()>,
    search: bool,
) -> Result<Preview> {
    parse(path, provider, DialogMode::normal(full), check, search)
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum DialogMode {
    Preview,
    Full,
    Latest,
}

impl DialogMode {
    pub(crate) fn normal(full: bool) -> Self {
        if full {
            Self::Full
        } else {
            Self::Preview
        }
    }

    // Latest keeps one question and replaces intermediate assistant messages.
    // Call only for a new message, after merging any streaming fragments.
    pub(crate) fn prepare(self, messages: &mut VecDeque<PreviewMessage>, role: &str) {
        if self == Self::Latest {
            if role == "user" {
                messages.clear();
            } else if messages.back().is_some_and(|m| m.role == "assistant") {
                messages.pop_back();
            }
        }
    }
}

// Feishu needs the current question even when many intermediate assistant
// messages would push it out of the UI's preview budget. Keep the normal
// identity, branch, rollback, size and damaged-record checks.
pub(crate) fn latest_turn(path: &Path, provider: Provider) -> Result<Preview> {
    let mut turn = parse(path, provider, DialogMode::Latest, &|| Ok(()), false)?;
    for message in &mut turn.messages {
        if message.text.len() > REPLY_BYTES {
            message.text = bounded_reply(&message.text, REPLY_BYTES);
            turn.truncated = true;
        }
    }
    Ok(turn)
}

fn parse(
    path: &Path,
    provider: Provider,
    mode: DialogMode,
    check: &dyn Fn() -> Result<()>,
    search: bool,
) -> Result<Preview> {
    let full = mode != DialogMode::Preview;
    if provider == Provider::Gemini && mode != DialogMode::Latest {
        return crate::gemini::dialog_checked(path, full, check);
    }
    // Determine the active Claude lineage before merging fragments or applying
    // the preview budget. Only retain links in the first pass, never discarded bodies.
    let stamp = || {
        std::fs::metadata(path)
            .ok()
            .map(|s| super::content_revision(&s))
    };
    let initial_stamp = stamp();
    if provider == Provider::Gemini {
        let mut result = crate::gemini::read_messages(path, mode, check)?.0;
        if initial_stamp.is_none() || initial_stamp != stamp() {
            result.warning = Some("会话正在写入，请稍后重试".into());
        }
        return Ok(result);
    }
    let active = if provider == Provider::Claude {
        let mut lineage = ClaudeLineage::default();
        let mut records = storage::Records::open(path, false)?;
        while let Some(v) = records.next_record()? {
            check()?;
            lineage.observe(&v);
        }
        lineage.finish()
    } else {
        Branch::default()
    };
    let max_messages = if full { usize::MAX } else { 500 };
    let max_bytes = if full { usize::MAX } else { 1024 * 1024 };
    let mut input = storage::Records::open(path, false)?;
    let mut session_id = None;
    let mut messages: VecDeque<PreviewMessage> = VecDeque::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;
    let mut previous_id = String::new();
    let mut timeline = CodexTimeline::default();
    let mut index = 0;
    while let Some(v) = input.next_record()? {
        check()?;
        if provider == Provider::Codex {
            if search
                && v["type"] == "session_meta"
                && v["payload"]["source"].get("subagent").is_some()
            {
                return Ok(Preview {
                    session_id: None,
                    warning: None,
                    messages: vec![],
                    truncated: false,
                });
            }
            if timeline.rolled_back() {
                index += 1;
                if !timeline.contains(index - 1) {
                    continue;
                }
            } else {
                timeline.observe(index, &v);
                index += 1;
                if timeline.rolled_back() {
                    // Only rolled-back transcripts require a second pass. A
                    // rollback may restore messages evicted by the preview cap.
                    while let Some(v) = input.next_record()? {
                        check()?;
                        timeline.observe(index, &v);
                        index += 1;
                    }
                    input = storage::Records::open(path, false)?;
                    messages.clear();
                    total_bytes = 0;
                    truncated = false;
                    index = 0;
                    continue;
                }
            }
        }
        if session_id.is_none() {
            session_id = if provider == Provider::Claude {
                v["sessionId"].as_str()
            } else if v["type"] == "session_meta" {
                v["payload"]["id"]
                    .as_str()
                    .or_else(|| v["payload"]["session_id"].as_str())
            } else {
                None
            }
            .map(str::to_owned);
        }
        let (p, role) = if provider == Provider::Claude {
            if !active.contains(&v) {
                continue;
            }
            let kind = v["type"].as_str().unwrap_or_default();
            if (kind != "user" && kind != "assistant")
                || v["isMeta"] == true
                || v["isSidechain"] == true
            {
                continue;
            }
            (&v["message"], kind)
        } else {
            if v["type"] != "response_item" {
                continue;
            }
            let p = &v["payload"];
            if p["type"] != "message" {
                // A separate call can follow text with no explicit commentary phase.
                if mode == DialogMode::Latest
                    && p["type"].as_str().is_some_and(super::is_codex_tool_item)
                {
                    mode.prepare(&mut messages, "assistant");
                }
                continue;
            }
            let role = p["role"].as_str().unwrap_or_default();
            if role != "user" && role != "assistant" {
                continue;
            }
            (p, role)
        };

        // The UI can show progress between tool calls. It is not a final answer.
        if mode == DialogMode::Latest
            && role == "assistant"
            && (p["phase"] == "commentary"
                || p["stop_reason"] == "tool_use"
                || p["stop_reason"] == "pause_turn"
                || (provider == Provider::Claude
                    && p["stop_reason"].is_null()
                    && p["content"].as_array().is_some_and(|blocks| {
                        blocks.iter().any(|b| {
                            matches!(b["type"].as_str(), Some("tool_use" | "server_tool_use"))
                        })
                    })))
        {
            mode.prepare(&mut messages, role);
            continue;
        }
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
        if body.len() > max_bytes {
            truncate_utf8(&mut body, max_bytes);
            truncated = true;
        }
        let id = p["id"].as_str().unwrap_or_default();
        if provider == Provider::Claude
            && role == "assistant"
            && !id.is_empty()
            && previous_id == id
            && messages.back().is_some_and(|m| m.role == role)
        {
            let m = messages.back_mut().expect("checked back exists");
            let before = m.text.len();
            if body.starts_with(&m.text) {
                m.text = body;
            } else if !m.text.ends_with(&body) {
                m.text.push('\n');
                m.text.push_str(&body);
            }
            if m.text.len() > max_bytes {
                truncate_utf8(&mut m.text, max_bytes);
                truncated = true;
            }
            total_bytes = total_bytes + m.text.len() - before;
        } else {
            mode.prepare(&mut messages, role);
            total_bytes += body.len();
            messages.push_back(PreviewMessage {
                role: role.into(),
                ts: storage::timestamp(&v["timestamp"]),
                text: body,
            });
        }
        previous_id = id.into();

        while messages.len() > max_messages || (total_bytes > max_bytes && messages.len() > 1) {
            if let Some(removed) = messages.pop_front() {
                total_bytes = total_bytes.saturating_sub(removed.text.len());
                truncated = true;
            }
        }
    }

    let warning = if initial_stamp != stamp() {
        Some("会话正在写入，当前内容可能不完整，请刷新后重试".to_string())
    } else {
        input.warning().or(active.warning).or(timeline.warning)
    };
    Ok(Preview {
        messages: messages.into(),
        session_id,
        warning,
        truncated,
    })
}

#[cfg(test)]
mod tests;
