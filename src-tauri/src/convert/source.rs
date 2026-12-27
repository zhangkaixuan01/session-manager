use super::tools::pair_tools;
use super::{Call, Output, Row, Source};
use crate::model::{Provider, Result};
use crate::sessions;
use crate::storage::{self, Roots};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

fn string(v: &Value) -> String {
    v.as_str().map(str::to_owned).unwrap_or_else(|| {
        if v.is_null() {
            String::new()
        } else {
            v.to_string()
        }
    })
}

fn output_text(v: &Value, unsupported: &mut usize) -> String {
    let mut block = |part: &Value| {
        if let Some(text) = part.as_str() {
            return text.to_owned();
        }
        if matches!(
            part.get("type").and_then(Value::as_str),
            None | Some("text" | "output_text" | "input_text")
        ) {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                return text.to_owned();
            }
        }
        *unsupported += 1;
        "[已略过非文本工具结果]".into()
    };
    match v {
        Value::Array(a) => a.iter().map(block).collect::<Vec<_>>().join("\n"),
        Value::Object(o) if o.contains_key("type") => block(v),
        _ => string(v),
    }
}

fn push_codex_call(rows: &mut Vec<Row>, ts: Option<i64>, call: Call) {
    if let Some(prev) = rows
        .last_mut()
        .filter(|r| r.role == "assistant" && r.outputs.is_empty())
    {
        if !prev.calls.iter().any(|c| c.id == call.id) {
            prev.calls.push(call);
        }
        return;
    }
    let mut row = Row::new("assistant", ts);
    row.calls.push(call);
    rows.push(row);
}

fn read_gemini(roots: &Roots, path: &Path, known_dirs: &[String]) -> Result<Source> {
    let conv = crate::gemini::load_records(path, true, &mut None)?
        .ok_or_else(|| String::from("没有可转换的 Gemini 会话内容"))?;
    let mut resolver = crate::gemini::ProjectResolver::load(roots);
    resolver.seed_known_dirs(known_dirs.iter().map(String::as_str));
    let cwd = resolver
        .resolve_for_file(path, conv.cwd.as_deref(), conv.project_hash.as_deref())
        .filter(|s| !s.trim().is_empty())
        .ok_or("源会话缺少 cwd，无法定位项目目录")?;

    let mut rows: Vec<Row> = Vec::new();
    let mut dropped_thoughts = 0usize;
    let mut unsupported_media = 0usize;
    let mut paired_call_ids: HashSet<String> = HashSet::new();

    for m in conv.messages {
        if crate::gemini::is_internal_gemini_context(&m.text)
            || crate::gemini::is_internal_gemini_slash_cmd(&m.role, &m.text)
        {
            continue;
        }
        dropped_thoughts += m.thought_count;
        unsupported_media += m.image_count;
        if m.role == "user" {
            let mut row = Row::new("user", m.timestamp);
            row.text = m.text;
            for out in m.standalone_outputs {
                let cid = out.id;
                if !paired_call_ids.contains(&cid) {
                    unsupported_media += out.omitted_media;
                    row.outputs.push(Output {
                        id: cid,
                        text: out.text,
                        error: out.is_error,
                    });
                }
            }
            if row.meaningful() {
                rows.push(row);
            }
        } else if m.role == "gemini" {
            let mut row = Row::new("assistant", m.timestamp);
            row.message_id = m.id;
            row.text = m.text;
            let mut out_row = Row::new("user", m.timestamp);
            for tc in m.tool_calls {
                unsupported_media += tc.omitted_media;
                let cid = tc.id;
                row.calls.push(Call {
                    id: cid.clone(),
                    name: tc.name,
                    args: tc.args.to_string(),
                });
                if let Some(res_text) = tc.result_text {
                    paired_call_ids.insert(cid.clone());
                    out_row.outputs.push(Output {
                        id: cid,
                        text: res_text,
                        error: tc.is_error,
                    });
                }
            }
            if row.meaningful() {
                rows.push(row);
            }
            if out_row.meaningful() {
                rows.push(out_row);
            }
        }
    }

    if rows.is_empty() {
        return Err("没有可转换的对话内容".into());
    }
    let mut warnings = Vec::new();
    if dropped_thoughts > 0 {
        warnings.push(format!(
            "已略过 {dropped_thoughts} 条不可跨 CLI 移植的思考记录"
        ));
    }
    if unsupported_media > 0 {
        warnings.push(format!(
            "已略过 {unsupported_media} 个目标格式不支持的内容块（如图片或内联媒体）"
        ));
    }
    Ok(Source {
        cwd,
        created: conv.start_time,
        rows: pair_tools(rows, &mut warnings),
        warnings,
    })
}

pub(super) fn read(
    roots: &Roots,
    path: &Path,
    provider: Provider,
    known_dirs: &[String],
) -> Result<Source> {
    if provider == Provider::Gemini {
        return read_gemini(roots, path, known_dirs);
    }
    let raw_records = storage::strict_history(path)?;
    let records = sessions::conversion_records(&raw_records, provider)?;
    let mut cwd = None;
    let mut created = None;
    let mut rows: Vec<Row> = vec![];
    let mut dropped = 0;
    let mut unsupported = 0;
    for v in records {
        created = created.or_else(|| storage::timestamp(&v["timestamp"]));
        let ts = storage::timestamp(&v["timestamp"]);
        if provider == Provider::Claude {
            cwd = cwd.or_else(|| v["cwd"].as_str().map(str::to_owned));
            if v["type"] == "relocated" {
                cwd = v["relocatedCwd"].as_str().map(str::to_owned).or(cwd);
            }
            if v["isMeta"] == true || v["isSidechain"] == true {
                continue;
            }
            let role = v["type"].as_str().unwrap_or_default();
            if role != "user" && role != "assistant" {
                continue;
            }
            let m = &v["message"];
            let mut row = Row::new(role, ts);
            row.message_id = m["id"].as_str().unwrap_or_default().into();
            let content = &m["content"];
            if let Some(s) = content.as_str() {
                if role == "assistant" || sessions::candidate(provider, s).is_some() {
                    row.text = s.into();
                }
            } else if let Some(blocks) = content.as_array() {
                for b in blocks {
                    match b["type"].as_str().unwrap_or_default() {
                        "text" => {
                            let s = string(&b["text"]);
                            if role == "assistant" || sessions::candidate(provider, &s).is_some() {
                                row.text.push_str(&s);
                            }
                        }
                        "thinking" | "redacted_thinking" => dropped += 1,
                        "tool_use" if role == "assistant" => {
                            if let (Some(id), Some(name)) = (b["id"].as_str(), b["name"].as_str()) {
                                row.calls.push(Call {
                                    id: id.to_owned(),
                                    name: name.into(),
                                    args: b.get("input").unwrap_or(&json!({})).to_string(),
                                });
                            }
                        }
                        "tool_result" if role == "user" => {
                            if let Some(id) = b["tool_use_id"].as_str() {
                                row.outputs.push(Output {
                                    id: id.to_owned(),
                                    text: output_text(&b["content"], &mut unsupported),
                                    error: b["is_error"] == true,
                                });
                            }
                        }
                        _ => unsupported += 1,
                    }
                }
            }
            if row.text.contains("<system-reminder>") {
                row.text = sessions::REMINDER_RE
                    .replace_all(&row.text, "")
                    .into_owned();
            }
            if !row.meaningful() {
                continue;
            }
            if role == "assistant"
                && !row.message_id.is_empty()
                && rows
                    .last()
                    .is_some_and(|p| p.role == role && p.message_id == row.message_id)
            {
                let prev = rows.last_mut().unwrap();
                if row.text.starts_with(&prev.text) {
                    prev.text = row.text;
                } else if !prev.text.ends_with(&row.text) {
                    prev.text.push_str(&row.text);
                }
                for c in row.calls {
                    if !prev.calls.iter().any(|p| p.id == c.id) {
                        prev.calls.push(c);
                    }
                }
            } else {
                rows.push(row);
            }
        } else {
            let p = &v["payload"];
            if v["type"] == "session_meta" {
                cwd = p["cwd"].as_str().map(str::to_owned);
                continue;
            }
            if v["type"] == "compacted" {
                // Keep full pre-compaction history if present; replacement history is only a fallback.
                if rows.is_empty() {
                    if let Some(items) = p["replacement_history"].as_array() {
                        for item in items {
                            codex_item(item, ts, &mut rows, &mut dropped, &mut unsupported);
                        }
                    }
                }
                continue;
            }
            if v["type"] == "response_item" {
                codex_item(p, ts, &mut rows, &mut dropped, &mut unsupported);
            }
        }
    }
    let cwd = cwd
        .filter(|s| !s.trim().is_empty())
        .ok_or("源会话缺少 cwd，无法定位项目目录")?;
    if rows.is_empty() {
        return Err("没有可转换的对话内容".into());
    }
    let mut warnings = vec![];
    if dropped > 0 {
        warnings.push(format!("已略过 {dropped} 条不可跨 CLI 移植的思考记录"));
    }
    if unsupported > 0 {
        warnings.push(format!(
            "已略过 {unsupported} 个目标格式不支持的内容块（如图片或特殊事件）"
        ));
    }
    Ok(Source {
        cwd,
        created,
        rows: pair_tools(rows, &mut warnings),
        warnings,
    })
}

fn codex_item(
    p: &Value,
    ts: Option<i64>,
    rows: &mut Vec<Row>,
    dropped: &mut usize,
    unsupported: &mut usize,
) {
    let kind = p["type"].as_str().unwrap_or_default();
    match kind {
        "message" => {
            let role = p["role"].as_str().unwrap_or_default();
            if role != "user" && role != "assistant" {
                return;
            }
            let mut row = Row::new(role, ts);
            let raw = sessions::text(&p["content"]);
            let visible = sessions::REMINDER_RE.replace_all(&raw, "");
            row.text = if role == "user" {
                sessions::candidate(Provider::Codex, &visible).unwrap_or_default()
            } else {
                visible.into_owned()
            };
            if let Some(blocks) = p["content"].as_array() {
                *unsupported += blocks
                    .iter()
                    .filter(|b| b.get("text").is_none() && !b.is_string())
                    .count();
            }
            if row.meaningful() {
                rows.push(row);
            }
        }
        "function_call" | "custom_tool_call" => {
            if let Some(id) = p["call_id"].as_str() {
                push_codex_call(
                    rows,
                    ts,
                    Call {
                        id: id.to_owned(),
                        name: p["name"].as_str().unwrap_or("tool").into(),
                        args: string(if kind == "function_call" {
                            &p["arguments"]
                        } else {
                            &p["input"]
                        }),
                    },
                );
            }
        }
        "function_call_output" | "custom_tool_call_output" => {
            if let Some(id) = p["call_id"].as_str() {
                let mut row = Row::new("user", ts);
                row.outputs.push(Output {
                    id: id.to_owned(),
                    text: output_text(&p["output"], unsupported),
                    error: false,
                });
                rows.push(row);
            }
        }
        "tool_search_call" => {
            if let Some(id) = p["call_id"].as_str() {
                push_codex_call(
                    rows,
                    ts,
                    Call {
                        id: id.to_owned(),
                        name: "tool_search".into(),
                        args: string(&p["arguments"]),
                    },
                );
            }
        }
        "tool_search_output" => {
            if let Some(id) = p["call_id"].as_str() {
                let mut row = Row::new("user", ts);
                row.outputs.push(Output {
                    id: id.to_owned(),
                    text: string(&p["tools"]),
                    error: false,
                });
                rows.push(row);
            }
        }
        "local_shell_call" => {
            if let Some(id) = p["call_id"].as_str().or_else(|| p["id"].as_str()) {
                push_codex_call(
                    rows,
                    ts,
                    Call {
                        id: id.to_owned(),
                        name: "local_shell".into(),
                        args: string(&p["action"]),
                    },
                );
            }
        }
        "local_shell_call_output" => {
            if let Some(id) = p["call_id"].as_str().or_else(|| p["id"].as_str()) {
                let mut row = Row::new("user", ts);
                row.outputs.push(Output {
                    id: id.to_owned(),
                    text: output_text(&p["output"], unsupported),
                    error: false,
                });
                rows.push(row);
            }
        }
        "web_search_call" => {
            let cid = p["call_id"]
                .as_str()
                .or_else(|| p["id"].as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("web_search_{}", uuid::Uuid::new_v4().simple()));
            let action_str = string(&p["action"]);
            push_codex_call(
                rows,
                ts,
                Call {
                    id: cid.clone(),
                    name: "web_search".into(),
                    args: action_str.clone(),
                },
            );
            let mut out_row = Row::new("user", ts);
            let (state, error) = match p["status"].as_str() {
                _ if !p["error"].is_null() => ("网页搜索失败", true),
                Some("completed" | "success") => ("网页搜索已完成", false),
                Some("failed" | "error") => ("网页搜索失败", true),
                Some("cancelled" | "canceled") => ("网页搜索已取消", true),
                Some("in_progress" | "searching" | "incomplete") => ("网页搜索未完成", true),
                _ => ("网页搜索结果未知", true),
            };
            out_row.outputs.push(Output {
                id: cid,
                text: format!("{state}：{action_str}"),
                error,
            });
            rows.push(out_row);
        }
        "reasoning" => {
            *dropped += 1;
        }
        _ => {
            *unsupported += 1;
        }
    }
}
