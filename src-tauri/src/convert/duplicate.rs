//! A same-CLI copy keeps native message blocks (including images and tool
//! results) but gets a fresh envelope. Never replay a terminal, permissions,
//! workspace snapshots or lifecycle events into the new session.
use super::{Row, Source};
use crate::model::{ConvertArgs, Provider, Result};
use crate::storage::{self, Roots};
use crate::{gemini, sessions};
use serde_json::Value;
use std::path::Path;

pub(super) fn title(base: &str) -> String {
    let base = base.trim_end_matches(" · 副本");
    format!("{} · 副本", storage::truncate(base, 120))
}

pub(super) fn read(
    roots: &Roots,
    path: &Path,
    args: &ConvertArgs,
    known_dirs: &[String],
) -> Result<Source> {
    let mut rows = Vec::new();
    let mut cwd = None;
    let mut created = None;
    if args.provider_id == Provider::Gemini {
        let conv = gemini::load_for_copy(path)?.ok_or("没有可复制的 Gemini 会话内容")?;
        if conv.session_id != args.session_id {
            return Err("Gemini 会话身份已变化，请刷新后重试".into());
        }
        let mut resolver = gemini::ProjectResolver::load(roots);
        resolver.seed_known_dirs(known_dirs.iter().map(String::as_str));
        cwd = resolver.resolve_for_file(path, conv.cwd.as_deref(), conv.project_hash.as_deref());
        created = conv.start_time;
        for m in conv.messages {
            if !matches!(m.role.as_str(), "user" | "gemini")
                || gemini::is_internal_gemini_context(&m.text)
                || gemini::is_internal_gemini_slash_cmd(&m.role, &m.text)
            {
                continue;
            }
            let mut row = Row::new(&m.role, m.timestamp);
            row.native = Some(*m.native.ok_or("Gemini 消息内容不完整")?);
            rows.push(row);
        }
    } else {
        let raw = storage::strict_history(path)?;
        for v in sessions::conversion_records(&raw, args.provider_id)? {
            let ts = storage::timestamp(&v["timestamp"]);
            created = created.or(ts);
            if args.provider_id == Provider::Claude {
                if v["type"] == "relocated" {
                    cwd = v["relocatedCwd"].as_str().map(str::to_owned).or(cwd);
                }
                cwd = cwd.or_else(|| v["cwd"].as_str().map(str::to_owned));
                if let Some(row) = claude(v, ts)? {
                    rows.push(row);
                }
            } else if v["type"] == "session_meta" {
                let meta = &v["payload"];
                if meta["id"].as_str().is_some_and(|id| id != args.session_id) {
                    return Err("Codex 会话身份已变化，请刷新后重试".into());
                }
                cwd = meta["cwd"].as_str().map(str::to_owned).or(cwd);
            } else if v["type"] == "response_item" {
                if let Some(row) = codex_item(&v["payload"], ts) {
                    rows.push(row);
                }
            } else if v["type"] == "compacted" {
                let payload = &v["payload"];
                // Some rollouts start at a compaction boundary. In that case
                // the replacement is the only surviving conversation.
                if rows.is_empty() {
                    if let Some(items) = payload["replacement_history"].as_array() {
                        rows.extend(items.iter().filter_map(|item| codex_item(item, ts)));
                        continue;
                    }
                }
                let mut row = Row::new("compacted", ts);
                row.native = Some(payload.clone());
                rows.push(row);
            }
        }
    }
    if !rows
        .iter()
        .any(|r| matches!(r.role.as_str(), "user" | "assistant" | "gemini"))
    {
        return Err("还没有可复制的对话，请先完成一轮对话".into());
    }
    Ok(Source {
        cwd: cwd
            .filter(|s| !s.trim().is_empty())
            .ok_or("源会话缺少项目目录")?,
        created,
        rows,
        warnings: Vec::new(),
    })
}

fn claude(v: &Value, ts: Option<i64>) -> Result<Option<Row>> {
    let Some(role @ ("user" | "assistant")) = v["type"].as_str() else {
        return Ok(None);
    };
    if v["isMeta"] == true || v["isSidechain"] == true {
        return Ok(None);
    }
    let m = &v["message"];
    let content = &m["content"];
    if !content.is_string() && !content.is_array() {
        return Err("Claude 消息内容不完整，请稍后重试".into());
    }
    if role == "user"
        && content
            .as_str()
            .is_some_and(|s| sessions::candidate(Provider::Claude, s).is_none())
    {
        return Ok(None);
    }
    let mut row = Row::new(role, ts);
    row.native = Some(m.clone());
    Ok(Some(row))
}

pub(super) fn codex_images(message: Option<&Value>) -> Vec<&str> {
    message
        .and_then(|m| m["content"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|part| part["image_url"].as_str())
        .collect()
}

// Build both Codex views from the retained response items. The original
// event_msg can precede the matching item and survive a rollback by itself.
fn codex_item(p: &Value, ts: Option<i64>) -> Option<Row> {
    let mut row = match p["type"].as_str()? {
        "message" => {
            let role @ ("user" | "assistant") = p["role"].as_str()? else {
                return None;
            };
            let mut row = Row::new(role, ts);
            let raw = sessions::text(&p["content"]);
            let visible = sessions::REMINDER_RE.replace_all(&raw, "");
            row.text = if role == "user" {
                let text = sessions::candidate(Provider::Codex, &visible);
                if text.is_none() && codex_images(Some(p)).is_empty() {
                    return None;
                }
                text.unwrap_or_default()
            } else {
                visible.into_owned()
            };
            row
        }
        kind if sessions::is_codex_tool_item(kind) => Row::new("tool", ts),
        _ => return None,
    };
    row.native = Some(p.clone());
    Some(row)
}
