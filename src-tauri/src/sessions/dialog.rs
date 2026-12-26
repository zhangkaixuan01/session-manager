use super::{candidate, text, REMINDER_RE};
use crate::model::{Preview, PreviewMessage, Provider, Result};
use crate::storage;
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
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
    if provider == Provider::Gemini {
        return crate::gemini::dialog(path, full);
    }
    // Determine the active Claude lineage before merging fragments or applying
    // the preview budget. Only retain links in the first pass, never discarded bodies.
    let stamp = || {
        std::fs::metadata(path)
            .ok()
            .map(|s| (s.len(), s.modified().ok()))
    };
    let initial_stamp = (provider == Provider::Claude).then(stamp);
    let active = if provider == Provider::Claude {
        claude_lineage(path)?
    } else {
        None
    };
    let max_messages = if full { usize::MAX } else { 500 };
    let max_bytes = if full { usize::MAX } else { 1024 * 1024 };
    let mut input = storage::Records::open(path, false)?;
    let mut session_id = None;
    let mut messages: VecDeque<PreviewMessage> = VecDeque::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;
    let mut previous_id = String::new();
    while let Some(v) = input.next_record()? {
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
            if let (Some(branch), Some(id)) = (&active, v["uuid"].as_str()) {
                if !id.is_empty() && !branch.contains(id) {
                    continue;
                }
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

    let warning = if initial_stamp.is_some_and(|before| before != stamp()) {
        Some("会话正在写入，当前内容可能不完整，请刷新后重试".to_string())
    } else {
        input.warning()
    };
    Ok(Preview {
        messages: messages.into(),
        session_id,
        warning,
        truncated,
    })
}

fn claude_lineage(path: &Path) -> Result<Option<HashSet<String>>> {
    let mut records = storage::Records::open(path, false)?;
    let mut parents = HashMap::new();
    let mut tip = None;
    while let Some(v) = records.next_record()? {
        let Some(id) = v["uuid"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let parent = v["parentUuid"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        parents.insert(id.to_owned(), parent);
        if matches!(v["type"].as_str(), Some("assistant" | "user"))
            && v["isMeta"] != true
            && v["isSidechain"] != true
        {
            tip = Some(id.to_owned());
        }
    }
    if tip.is_none() {
        return Ok(None);
    }
    let mut active = HashSet::new();
    while let Some(id) = tip {
        tip = parents.remove(&id).flatten();
        if !active.insert(id) {
            break;
        }
    }
    Ok(Some(active))
}
