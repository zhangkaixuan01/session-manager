use crate::storage;
use serde_json::{json, Value};
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct GeminiToolCall {
    pub id: String,
    pub name: String,
    pub args: Value,
    pub result_text: Option<String>,
    pub is_error: bool,
    pub omitted_media: usize,
}

#[derive(Debug, Clone)]
pub struct GeminiToolOutput {
    pub id: String,
    pub text: String,
    pub is_error: bool,
    pub omitted_media: usize,
}

#[derive(Debug, Clone)]
pub struct GeminiMessage {
    // Only needed for a same-CLI copy. Scans and previews don't retain media.
    pub(crate) native: Option<Box<Value>>,
    pub id: String,
    pub role: String, // "user" | "gemini" | "info" | "error" | "warning"
    pub timestamp: Option<i64>,
    pub text: String,
    pub image_count: usize,
    pub thought_count: usize,
    pub(crate) has_tools: bool,
    pub tool_calls: Vec<GeminiToolCall>,
    pub standalone_outputs: Vec<GeminiToolOutput>,
}

#[derive(Debug, Clone)]
pub struct LoadedGeminiConversation {
    pub session_id: String,
    pub project_hash: Option<String>,
    pub cwd: Option<String>,
    pub start_time: Option<i64>,
    pub last_updated: Option<i64>,
    pub custom_summary: Option<String>,
    pub kind: Option<String>,
    pub messages: Vec<GeminiMessage>,
}

pub fn extract_parts_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.to_owned();
    }
    let Some(arr) = content.as_array() else {
        if let Some(s) = content.get("text").and_then(Value::as_str) {
            return s.to_owned();
        }
        return String::new();
    };
    let mut out = String::new();
    for part in arr {
        if let Some(s) = part.as_str() {
            out.push_str(s);
        } else if part.get("thought") != Some(&Value::Bool(true)) {
            if let Some(t) = part.get("text").and_then(Value::as_str) {
                out.push_str(t);
            }
        }
    }
    out
}

pub fn extract_tool_result_text(result: &Value) -> Option<String> {
    tool_result(result).0
}

// Preserve structured text responses, but never serialize inline attachments
// as JSON when a tool returns only media or embeds it in a function response.
fn tool_result(result: &Value) -> (Option<String>, usize) {
    fn count_media(part: &Value) -> usize {
        if part.get("inlineData").is_some() || part.get("fileData").is_some() {
            return 1;
        }
        match part {
            Value::Array(parts) => parts.iter().map(count_media).sum(),
            Value::Object(fields) => fields.values().map(count_media).sum(),
            _ => 0,
        }
    }
    fn visible_text(part: &Value, chunks: &mut Vec<String>) {
        if part.get("inlineData").is_some() || part.get("fileData").is_some() {
            chunks.push("[已略过非文本工具结果]".into());
            return;
        }
        match part {
            Value::String(s) => chunks.push(s.clone()),
            Value::Array(parts) => {
                for part in parts {
                    visible_text(part, chunks);
                }
            }
            Value::Object(_) => {
                for key in [
                    "text",
                    "functionResponse",
                    "response",
                    "parts",
                    "output",
                    "error",
                    "content",
                ] {
                    if let Some(value) = part.get(key) {
                        visible_text(value, chunks);
                    }
                }
            }
            _ => {}
        }
    }
    let omitted = count_media(result);
    if omitted == 0 {
        return (text_only_result(result), 0);
    }
    let mut chunks = Vec::new();
    visible_text(result, &mut chunks);
    if chunks.is_empty() {
        chunks.push("[已略过非文本工具结果]".into());
    }
    (Some(chunks.join("\n")), omitted)
}

fn text_only_result(result: &Value) -> Option<String> {
    if result.is_null() {
        return None;
    }
    if let Some(s) = result.as_str() {
        return Some(s.to_owned());
    }
    if let Some(arr) = result.as_array() {
        let mut chunks = Vec::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                chunks.push(s.to_owned());
            } else if let Some(t) = item.get("text").and_then(Value::as_str) {
                chunks.push(t.to_owned());
            } else if let Some(fr) = item.get("functionResponse") {
                let resp = &fr["response"];
                if let Some(out) = resp.get("output").and_then(Value::as_str) {
                    chunks.push(out.to_owned());
                } else if let Some(err) = resp.get("error").and_then(Value::as_str) {
                    chunks.push(err.to_owned());
                } else if !resp.is_null() {
                    chunks.push(resp.to_string());
                }
            }
        }
        if !chunks.is_empty() {
            return Some(chunks.join("\n"));
        }
    }
    if let Some(fr) = result.get("functionResponse") {
        let resp = &fr["response"];
        if let Some(out) = resp.get("output").and_then(Value::as_str) {
            return Some(out.to_owned());
        }
        if let Some(err) = resp.get("error").and_then(Value::as_str) {
            return Some(err.to_owned());
        }
        if !resp.is_null() {
            return Some(resp.to_string());
        }
    }
    Some(result.to_string())
}

pub fn is_internal_gemini_context(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("<session_context>") || t.starts_with("<hook_context>")
}

pub fn is_internal_gemini_slash_cmd(role: &str, text: &str) -> bool {
    if role != "user" {
        return false;
    }
    let t = text.trim();
    t.starts_with("/chat ") || t == "/resume" || t == "/quit" || t == "/exit"
}

fn count_media_and_thoughts(content: &Value) -> (usize, usize) {
    let Some(arr) = content.as_array() else {
        return (0, 0);
    };
    let mut images = 0usize;
    let mut thoughts = 0usize;
    for part in arr {
        if part.get("thought") == Some(&Value::Bool(true)) {
            thoughts += 1;
        }
        let inline_mime = part
            .get("inlineData")
            .and_then(|d| d.get("mimeType"))
            .and_then(Value::as_str);
        let file_mime = part
            .get("fileData")
            .and_then(|d| d.get("mimeType"))
            .and_then(Value::as_str);
        if inline_mime
            .or(file_mime)
            .is_some_and(|m| m.starts_with("image/"))
        {
            images += 1;
        }
    }
    (images, thoughts)
}

pub(super) fn extract_workspace_from_context(text: &str) -> Option<String> {
    let trimmed = text.trim_start();
    if !trimmed.starts_with("<session_context>") {
        return None;
    }
    let marker = "**Workspace Directories:**";
    let idx = trimmed.find(marker)?;
    let after = &trimmed[idx + marker.len()..];
    for line in after.lines() {
        let clean = line.trim_start();
        if clean.is_empty() {
            continue;
        }
        if clean.starts_with("- **") || clean.starts_with("</session_context>") {
            break;
        }
        if let Some(dir) = clean.strip_prefix("- ") {
            let d = dir.trim_start();
            if !d.is_empty() {
                return Some(d.to_owned());
            }
        }
    }
    None
}

fn parse_tool_calls(v: &Value) -> Vec<GeminiToolCall> {
    let mut calls = Vec::new();
    if let Some(arr) = v.get("toolCalls").and_then(Value::as_array) {
        for tc in arr {
            let Some(name) = tc
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let id = tc
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
            let args = tc.get("args").cloned().unwrap_or_else(|| json!({}));
            let (result_text, omitted_media) = tool_result(&tc["result"]);
            let is_error = tc.get("status").and_then(Value::as_str) == Some("error")
                || tc
                    .get("result")
                    .and_then(|r| r.as_array())
                    .is_some_and(|items| {
                        items
                            .iter()
                            .any(|it| !it["functionResponse"]["response"]["error"].is_null())
                    });
            calls.push(GeminiToolCall {
                id,
                name: name.to_owned(),
                args,
                result_text,
                omitted_media,
                is_error,
            });
        }
    }
    if let Some(parts) = v.get("content").and_then(Value::as_array) {
        for part in parts {
            let Some(fc) = part.get("functionCall") else {
                continue;
            };
            let Some(name) = fc
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let id_opt = fc
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            if let Some(existing_id) = id_opt {
                if calls.iter().any(|c| c.id == existing_id) {
                    continue;
                }
            } else if calls.iter().any(|c| c.name == name) {
                continue;
            }
            let id = id_opt
                .map(str::to_owned)
                .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
            let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
            calls.push(GeminiToolCall {
                id,
                name: name.to_owned(),
                args,
                result_text: None,
                omitted_media: 0,
                is_error: false,
            });
        }
    }
    calls
}

fn parse_standalone_outputs(v: &Value) -> Vec<GeminiToolOutput> {
    let mut outputs = Vec::new();
    let Some(parts) = v.get("content").and_then(Value::as_array) else {
        return outputs;
    };
    for part in parts {
        let Some(fr) = part.get("functionResponse") else {
            continue;
        };
        let id = fr
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| fr.get("name").and_then(Value::as_str))
            .filter(|s| !s.is_empty())
            .unwrap_or("tool_response")
            .to_owned();
        let resp = &fr["response"];
        let is_error = !resp["error"].is_null();
        let (text, omitted_media) = tool_result(part);
        if let Some(text) = text {
            outputs.push(GeminiToolOutput {
                id,
                text,
                is_error,
                omitted_media,
            });
        }
    }
    outputs
}

pub(super) fn parse_message_record(v: &Value, display_only: bool) -> Option<GeminiMessage> {
    let id = v.get("id")?.as_str()?.to_owned();
    if v.get("$patch").is_some() || v.get("sessionId").is_some() {
        return None;
    }
    let role = match v.get("type").and_then(Value::as_str)? {
        r @ ("user" | "gemini" | "info" | "error" | "warning") => r.to_owned(),
        _ => return None,
    };
    let display = v
        .get("displayContent")
        .map(extract_parts_text)
        .filter(|s| !s.trim().is_empty());
    let text = display.unwrap_or_else(|| extract_parts_text(&v["content"]));
    let (image_count, thought_count) = count_media_and_thoughts(&v["content"]);
    let timestamp = storage::timestamp(&v["timestamp"]);
    let tool_calls = if display_only {
        vec![]
    } else {
        parse_tool_calls(v)
    };
    let has_name = |tc: &Value| tc["name"].as_str().is_some_and(|name| !name.is_empty());
    let has_tools = if display_only {
        v["toolCalls"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(has_name))
            || v["content"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|part| has_name(&part["functionCall"])))
    } else {
        !tool_calls.is_empty()
    };
    let standalone_outputs = if role == "user" && !display_only {
        parse_standalone_outputs(v)
    } else {
        Vec::new()
    };
    Some(GeminiMessage {
        native: None,
        id,
        role,
        timestamp,
        text,
        image_count,
        thought_count,
        has_tools,
        tool_calls,
        standalone_outputs,
    })
}

pub(super) fn apply_message_patch(
    messages: &mut [GeminiMessage],
    index_by_id: &HashMap<String, usize>,
    patch: &Value,
) {
    let Some(id) = patch.get("id").and_then(Value::as_str) else {
        return;
    };
    let Some(&idx) = index_by_id.get(id) else {
        return;
    };
    let Some(msg) = messages.get_mut(idx) else {
        return;
    };
    if let Some(content) = patch.get("content") {
        if let Some(native) = msg.native.as_deref_mut() {
            native["content"] = content.clone();
            if let Some(obj) = native.as_object_mut() {
                obj.remove("displayContent");
            }
        }
        msg.text = extract_parts_text(content);
        let (images, thoughts) = count_media_and_thoughts(content);
        msg.image_count = images;
        msg.thought_count = thoughts;
    }
    if let Some(display) = patch.get("displayContent") {
        let text = extract_parts_text(display);
        if !text.trim().is_empty() {
            msg.text = text;
        }
    }
    if let (Some(native), Some(display)) = (msg.native.as_deref_mut(), patch.get("displayContent"))
    {
        native["displayContent"] = display.clone();
    }
    if let Some(tc_patches) = patch.get("toolCalls").and_then(Value::as_array) {
        for tcp in tc_patches {
            let Some(tc_id) = tcp.get("id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(call) = msg
                .native
                .as_deref_mut()
                .and_then(|v| v["toolCalls"].as_array_mut())
                .and_then(|calls| calls.iter_mut().find(|tc| tc["id"] == tc_id))
                .and_then(Value::as_object_mut)
            {
                if let Some(fields) = tcp.as_object() {
                    call.extend(fields.clone());
                }
            }
            if let Some(existing) = msg.tool_calls.iter_mut().find(|c| c.id == tc_id) {
                if let Some(res) = tcp.get("result") {
                    (existing.result_text, existing.omitted_media) = tool_result(res);
                }
                if let Some(st) = tcp.get("status").and_then(Value::as_str) {
                    existing.is_error = st == "error";
                }
            }
        }
    }
}

pub(super) fn rebuild_index(messages: &[GeminiMessage]) -> HashMap<String, usize> {
    messages
        .iter()
        .enumerate()
        .map(|(i, m)| (m.id.clone(), i))
        .collect()
}
