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
    let max_messages = if full { usize::MAX } else { 500 };
    let max_bytes = if full { usize::MAX } else { 1024 * 1024 };
    let mut input = storage::Records::open(path, false)?;
    let mut session_id = None;
    let mut messages: VecDeque<(Option<String>, PreviewMessage)> = VecDeque::new();
    let mut uuid_to_parent: HashMap<String, Option<String>> = HashMap::new();
    let mut tip_uuid: Option<String> = None;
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
        let mut rec_uuid: Option<String> = None;
        let (p, role) = if provider == Provider::Claude {
            if let Some(u) = v["uuid"].as_str().filter(|s| !s.is_empty()) {
                let parent = v["parentUuid"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                uuid_to_parent.insert(u.to_owned(), parent);
                rec_uuid = Some(u.to_owned());
            }
            let kind = v["type"].as_str().unwrap_or_default();
            if (kind != "user" && kind != "assistant")
                || v["isMeta"] == true
                || v["isSidechain"] == true
            {
                continue;
            }
            if let Some(ref u) = rec_uuid {
                tip_uuid = Some(u.clone());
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
            && messages.back().is_some_and(|(_, m)| m.role == role)
        {
            let (last_u, m) = messages.back_mut().expect("checked back exists");
            if rec_uuid.is_some() {
                *last_u = rec_uuid;
            }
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
            messages.push_back((
                rec_uuid,
                PreviewMessage {
                    role: role.into(),
                    ts: storage::timestamp(&v["timestamp"]),
                    text: body,
                },
            ));
        }
        previous_id = id.into();

        while messages.len() > max_messages || (total_bytes > max_bytes && messages.len() > 1) {
            if let Some((_, removed)) = messages.pop_front() {
                total_bytes = total_bytes.saturating_sub(removed.text.len());
                truncated = true;
            }
        }
    }

    let final_messages: Vec<PreviewMessage> =
        if provider == Provider::Claude && tip_uuid.is_some() && !uuid_to_parent.is_empty() {
            let mut active = HashSet::new();
            let mut curr = tip_uuid.as_deref();
            while let Some(u) = curr {
                if !active.insert(u) {
                    break;
                }
                curr = uuid_to_parent.get(u).and_then(Option::as_deref);
            }
            messages
                .into_iter()
                .filter(|(u, _)| u.as_deref().is_none_or(|id| active.contains(id)))
                .map(|(_, m)| m)
                .collect()
        } else {
            messages.into_iter().map(|(_, m)| m).collect()
        };

    Ok(Preview {
        messages: final_messages,
        session_id,
        warning: input.warning(),
        truncated,
    })
}
