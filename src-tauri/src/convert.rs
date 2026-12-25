use crate::{
    db,
    model::{ConvertArgs, Provider, Result},
    sessions,
    storage::{self, Roots},
};
use chrono::{Local, Utc};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Clone, Debug)]
struct Call {
    id: String,
    name: String,
    args: String,
}

#[derive(Clone, Debug)]
struct Output {
    id: String,
    text: String,
    error: bool,
}

#[derive(Clone, Debug)]
struct Row {
    role: String,
    ts: Option<i64>,
    text: String,
    calls: Vec<Call>,
    outputs: Vec<Output>,
    message_id: String,
}

impl Row {
    fn new(role: &str, ts: Option<i64>) -> Self {
        Self {
            role: role.into(),
            ts,
            text: String::new(),
            calls: vec![],
            outputs: vec![],
            message_id: String::new(),
        }
    }

    fn meaningful(&self) -> bool {
        !self.text.trim().is_empty() || !self.calls.is_empty() || !self.outputs.is_empty()
    }
}

struct Source {
    cwd: String,
    created: Option<i64>,
    rows: Vec<Row>,
    warnings: Vec<String>,
}

/// Generate an RFC 9562 time-ordered UUIDv7 matching modern Codex thread ID conventions.
fn mint_codex_uuid(now_ms: i64) -> String {
    let ts = now_ms.max(0) as u64;
    let mut bytes = *Uuid::new_v4().as_bytes();
    bytes[0] = ((ts >> 40) & 0xff) as u8;
    bytes[1] = ((ts >> 32) & 0xff) as u8;
    bytes[2] = ((ts >> 24) & 0xff) as u8;
    bytes[3] = ((ts >> 16) & 0xff) as u8;
    bytes[4] = ((ts >> 8) & 0xff) as u8;
    bytes[5] = (ts & 0xff) as u8;
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes).to_string()
}

/// Anthropic requires `tool_use.id` to match `^[a-zA-Z0-9_-]+$`.
fn sanitize_tool_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return format!("call_{}", Uuid::new_v4().simple());
    }
    trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Reconstruct only the active conversation lineage when a Claude session contains abandoned
/// retry/edit branches (`uuid -> parentUuid` tree, including intermediate `attachment` nodes).
fn filter_claude_active_branch(records: &[Value]) -> Vec<&Value> {
    let mut uuid_to_parent: HashMap<&str, Option<&str>> = HashMap::new();
    let mut tip: Option<&str> = None;

    for v in records {
        if let Some(u) = v["uuid"].as_str().filter(|s| !s.is_empty()) {
            let parent = v["parentUuid"].as_str().filter(|s| !s.is_empty());
            uuid_to_parent.insert(u, parent);
            let kind = v["type"].as_str().unwrap_or_default();
            if (kind == "user" || kind == "assistant")
                && v["isSidechain"] != true
                && v["isMeta"] != true
            {
                tip = Some(u);
            }
        }
    }

    if tip.is_none() || uuid_to_parent.is_empty() {
        return records.iter().collect();
    }

    let mut active = HashSet::new();
    let mut curr = tip;
    while let Some(u) = curr {
        if !active.insert(u) {
            break;
        }
        curr = uuid_to_parent.get(u).copied().flatten();
    }

    records
        .iter()
        .filter(|v| {
            v["uuid"]
                .as_str()
                .filter(|s| !s.is_empty())
                .is_none_or(|u| active.contains(u))
        })
        .collect()
}

fn string(v: &Value) -> String {
    v.as_str().map(str::to_owned).unwrap_or_else(|| {
        if v.is_null() {
            String::new()
        } else {
            v.to_string()
        }
    })
}

fn output_text(v: &Value) -> String {
    if v.is_array() {
        let t = sessions::text(v);
        if t.is_empty() {
            v.to_string()
        } else {
            t
        }
    } else {
        string(v)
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
                let cid = sanitize_tool_id(&out.id);
                if !paired_call_ids.contains(&cid) {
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
                let cid = sanitize_tool_id(&tc.id);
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

fn read(roots: &Roots, path: &Path, provider: Provider, known_dirs: &[String]) -> Result<Source> {
    if provider == Provider::Gemini {
        return read_gemini(roots, path, known_dirs);
    }
    let raw_records = storage::strict_history(path)?;
    let records: Vec<&Value> = if provider == Provider::Claude {
        filter_claude_active_branch(&raw_records)
    } else {
        raw_records.iter().collect()
    };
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
                                    id: sanitize_tool_id(id),
                                    name: name.into(),
                                    args: b.get("input").unwrap_or(&json!({})).to_string(),
                                });
                            }
                        }
                        "tool_result" if role == "user" => {
                            if let Some(id) = b["tool_use_id"].as_str() {
                                row.outputs.push(Output {
                                    id: sanitize_tool_id(id),
                                    text: output_text(&b["content"]),
                                    error: b["is_error"] == true,
                                });
                            }
                        }
                        _ => unsupported += 1,
                    }
                }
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
            let text = sessions::text(&p["content"]);
            row.text = if role == "user" {
                sessions::candidate(Provider::Codex, &text).unwrap_or_default()
            } else {
                text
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
                        id: sanitize_tool_id(id),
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
                    id: sanitize_tool_id(id),
                    text: output_text(&p["output"]),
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
                        id: sanitize_tool_id(id),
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
                    id: sanitize_tool_id(id),
                    text: output_text(&p["tools"]),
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
                        id: sanitize_tool_id(id),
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
                    id: sanitize_tool_id(id),
                    text: output_text(&p["output"]),
                    error: false,
                });
                rows.push(row);
            }
        }
        "web_search_call" => {
            let cid = p["call_id"]
                .as_str()
                .map(sanitize_tool_id)
                .unwrap_or_else(|| format!("web_search_{}", rows.len()));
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
            out_row.outputs.push(Output {
                id: cid,
                text: format!("网页搜索已完成：{action_str}"),
                error: false,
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

// Claude requires one result for every call immediately after its assistant message.
// Move results next to calls, retain unpaired outputs as plain text, and explicitly mark missing results.
fn pair_tools(rows: Vec<Row>, warnings: &mut Vec<String>) -> Vec<Row> {
    let mut outputs: HashMap<String, Output> = HashMap::new();
    for row in &rows {
        for o in &row.outputs {
            outputs.entry(o.id.clone()).or_insert_with(|| o.clone());
        }
    }
    let all_calls: HashSet<_> = rows
        .iter()
        .flat_map(|r| r.calls.iter().map(|c| c.id.clone()))
        .collect();
    let mut seen = HashSet::new();
    let mut missing = 0;
    let mut orphan = 0;
    let mut out = vec![];
    for mut row in rows {
        for o in &row.outputs {
            if !all_calls.contains(&o.id) {
                row.text
                    .push_str(&format!("\n[历史工具结果 {}]\n{}", o.id, o.text));
                orphan += 1;
            }
        }
        row.outputs.clear();
        row.calls.retain(|c| seen.insert(c.id.clone()));
        if !row.meaningful() {
            continue;
        }
        let mut results = Row::new("user", row.ts);
        for c in &row.calls {
            results
                .outputs
                .push(outputs.remove(&c.id).unwrap_or_else(|| {
                    missing += 1;
                    Output {
                        id: c.id.clone(),
                        text: "源会话未记录工具结果（转换时补齐，未重新执行）".into(),
                        error: true,
                    }
                }));
        }
        out.push(row);
        if results.meaningful() {
            out.push(results);
        }
    }
    if missing > 0 {
        warnings.push(format!(
            "已为 {missing} 个未完成工具调用补齐错误结果，未重新执行工具"
        ));
    }
    if orphan > 0 {
        warnings.push(format!("已将 {orphan} 条无对应调用的工具结果保留为文本"));
    }
    out
}

fn latest_headers(roots: &Roots, provider: Provider, cwd: &str) -> Vec<Value> {
    let mut paths: Vec<_> = roots
        .session_roots(provider)
        .iter()
        .flat_map(|r| storage::files(r))
        .filter(|p| p.extension().is_some_and(|e| e == "jsonl" || e == "zst"))
        .collect();
    paths.sort_by_cached_key(|p| {
        std::cmp::Reverse(fs::metadata(p).ok().and_then(|m| m.modified().ok()))
    });
    for p in paths.into_iter().take(10) {
        if let Ok(lines) = storage::head(&p, 40) {
            if lines.iter().any(|v| {
                v["cwd"]
                    .as_str()
                    .or_else(|| v["payload"]["cwd"].as_str())
                    .is_some_and(|dir| {
                        storage::normalize_dir_key(dir) == storage::normalize_dir_key(cwd)
                    })
            }) {
                return lines;
            }
        }
    }
    vec![]
}

fn resolve_claude_project_dir(roots: &Roots, cwd: &str) -> PathBuf {
    let projects_root = roots.claude.join("projects");
    let target_key = storage::normalize_dir_key(cwd);
    if let Ok(entries) = fs::read_dir(&projects_root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let Ok(sub_entries) = fs::read_dir(&dir) else {
                continue;
            };
            for f in sub_entries.flatten() {
                let p = f.path();
                let name = p.file_name().unwrap_or_default().to_string_lossy();
                if !name.ends_with(".jsonl") || name.starts_with("agent-") {
                    continue;
                }
                if let Ok(lines) = storage::head(&p, 40) {
                    if let Some(found) = lines.iter().find_map(|v| v["cwd"].as_str()) {
                        if storage::normalize_dir_key(found) == target_key {
                            return dir;
                        }
                        break;
                    }
                }
            }
        }
    }
    let escaped: String = cwd
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    projects_root.join(escaped)
}

struct CodexCopyMeta<'a> {
    id: &'a str,
    file: &'a Path,
    cwd: &'a str,
    title: &'a str,
    first_user_message: &'a str,
    originator: &'a str,
    version: &'a str,
    model_provider: &'a str,
    model: &'a str,
    approval_mode: &'a str,
    sandbox_policy_json: &'a str,
    now_ms: i64,
}

fn register_codex_copy(
    roots: &Roots,
    meta: &CodexCopyMeta<'_>,
    warnings: &mut Vec<String>,
) -> Result<()> {
    // Use `history_mode: "legacy"` because `paginated` requires pre-projected rows in
    // `thread_history_1.sqlite`; `legacy` instructs Codex to load directly from `rollout_path`.
    let row = json!({
        "id": meta.id,
        "rollout_path": meta.file.to_string_lossy(),
        "created_at": meta.now_ms / 1000,
        "updated_at": meta.now_ms / 1000,
        "source": "cli",
        "model_provider": meta.model_provider,
        "cwd": meta.cwd,
        "title": meta.title,
        "name": meta.title,
        "sandbox_policy": meta.sandbox_policy_json,
        "approval_mode": meta.approval_mode,
        "tokens_used": 0,
        "has_user_event": 1,
        "archived": 0,
        "cli_version": meta.version,
        "first_user_message": meta.first_user_message,
        "memory_mode": "enabled",
        "model": meta.model,
        "reasoning_effort": "medium",
        "created_at_ms": meta.now_ms,
        "updated_at_ms": meta.now_ms,
        "thread_source": "user",
        "preview": meta.first_user_message,
        "recency_at": meta.now_ms / 1000,
        "recency_at_ms": meta.now_ms,
        "history_mode": "legacy",
        "originator": meta.originator,
    });
    let (registered, errors) = db::register(roots, &row);
    if registered == 0 && roots.db_paths().iter().any(|p| p.exists()) {
        // Only remove the newly created unregistered copy, never the source.
        let cleanup = fs::remove_file(meta.file);
        return Err(format!(
            "Codex 数据库注册失败，{}：{}",
            if cleanup.is_ok() {
                "已撤销本次副本"
            } else {
                "副本保留在目标会话目录"
            },
            errors.join("；")
        ));
    }
    if registered == 0 {
        warnings.push(
            "未找到 Codex 状态数据库；副本已生成，需由 Codex 扫描发现。如无法恢复，请先运行一次 Codex 后再操作。"
                .into(),
        );
    }
    warnings.extend(errors.into_iter().map(|s| format!("部分数据库未注册：{s}")));
    if let Err(e) = storage::append(
        &roots.codex.join("session_index.jsonl"),
        &json!({"id":meta.id,"thread_name":meta.title,"updated_at":storage::iso(Some(meta.now_ms))}),
    ) {
        warnings.push(format!("副本已生成，标题索引写入失败：{e}"));
    }
    Ok(())
}

fn stamp(lines: &mut Vec<Value>, kind: &str, payload: Value, ts: Option<i64>) {
    lines.push(
        json!({"type":kind,"payload":payload,"timestamp":storage::iso(ts),"ordinal":lines.len()}),
    );
}

fn default_codex_policies(baseline: &[Value], config: &toml::Value) -> (String, Value) {
    let baseline_turn = baseline
        .iter()
        .find(|v| v["type"] == "turn_context")
        .map(|v| &v["payload"]);
    let approval = config
        .get("approval_policy")
        .and_then(toml::Value::as_str)
        .or_else(|| baseline_turn.and_then(|p| p["approval_policy"].as_str()))
        .unwrap_or("on-request")
        .to_owned();
    let sandbox = baseline_turn
        .and_then(|p| p.get("sandbox_policy"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "type": "workspace-write",
                "network_access": false,
                "exclude_tmpdir_env_var": false,
                "exclude_slash_tmp": false,
            })
        });
    (approval, sandbox)
}

pub fn convert(roots: &Roots, args: &ConvertArgs) -> Result<Value> {
    convert_with_known_dirs(roots, args, &[])
}

pub fn convert_with_known_dirs(
    roots: &Roots,
    args: &ConvertArgs,
    known_dirs: &[String],
) -> Result<Value> {
    let source = roots.verify(args.provider_id, &args.source_path, Some(&args.session_id))?;
    let mut src = read(roots, &source, args.provider_id, known_dirs)?;
    let target = match args.target_provider {
        Some(tp) if tp == args.provider_id => {
            return Err("目标引擎不能与源会话引擎相同".into());
        }
        Some(tp) => tp,
        None => match args.provider_id {
            Provider::Claude => Provider::Codex,
            Provider::Codex | Provider::Gemini => Provider::Claude,
        },
    };
    let now_ms = Utc::now().timestamp_millis();
    let id = if target == Provider::Codex {
        mint_codex_uuid(now_ms)
    } else {
        Uuid::new_v4().to_string()
    };
    let label = match args.provider_id {
        Provider::Claude => "Claude",
        Provider::Codex => "Codex",
        Provider::Gemini => "Gemini",
    };
    let raw_base = args
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("未命名会话");
    let mut clean_base = raw_base;
    while let Some(stripped) = clean_base
        .strip_suffix("⟲自Claude")
        .or_else(|| clean_base.strip_suffix("⟲自Codex"))
        .or_else(|| clean_base.strip_suffix("⟲自Gemini"))
    {
        clean_base = stripped.trim_end();
    }
    if clean_base.is_empty() {
        clean_base = "未命名会话";
    }
    let title = format!("{} ⟲自{label}", storage::truncate(clean_base, 120));
    let baseline = if target == Provider::Gemini {
        Vec::new()
    } else {
        latest_headers(roots, target, &src.cwd)
    };
    let file_path = if target == Provider::Claude {
        let version = baseline
            .iter()
            .find_map(|v| v["version"].as_str())
            .unwrap_or("2.1.311");
        let model = baseline
            .iter()
            .find_map(|v| v["message"]["model"].as_str())
            .unwrap_or("claude");
        let project_dir = resolve_claude_project_dir(roots, &src.cwd);
        let file = project_dir.join(format!("{id}.jsonl"));
        let mut lines = vec![];
        let mut parent: Option<String> = None;
        for row in &src.rows {
            let mut blocks = vec![];
            for output in &row.outputs {
                blocks.push(json!({"type":"tool_result","tool_use_id":output.id,"content":output.text,"is_error":output.error}));
            }
            if !row.text.trim().is_empty() {
                blocks.push(json!({"type":"text","text":row.text}));
            }
            for call in &row.calls {
                let input = serde_json::from_str::<Value>(&call.args)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({"input":call.args}));
                blocks.push(json!({"type":"tool_use","id":call.id,"name":call.name,"input":input}));
            }
            let message = if row.role == "assistant" {
                json!({"id":format!("msg_{}",Uuid::new_v4().simple()),"type":"message","role":"assistant","model":model,"content":blocks,"stop_reason":if row.calls.is_empty(){"end_turn"}else{"tool_use"},"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}})
            } else {
                json!({"role":"user","content":blocks})
            };
            let uid = Uuid::new_v4().to_string();
            lines.push(json!({"parentUuid":parent,"uuid":uid,"isSidechain":false,"type":row.role,"message":message,"timestamp":storage::iso(row.ts),"cwd":src.cwd,"sessionId":id,"version":version,"gitBranch":"HEAD","userType":"external"}));
            parent = Some(uid);
        }
        lines.push(json!({"type":"custom-title","customTitle":title,"sessionId":id}));
        storage::write_new(&file, &lines)?;
        file
    } else if target == Provider::Gemini {
        let (chats_dir, project_hash) =
            crate::gemini::ensure_project_chats_dir(&roots.gemini, &src.cwd)?;
        let ts_slug = Utc::now().format("%Y-%m-%dT%H-%M").to_string();
        let short_id: String = id.chars().take(8).collect();
        let mut filename = format!("session-{ts_slug}-{short_id}.jsonl");
        let mut collision = 1usize;
        while chats_dir.join(&filename).exists() {
            filename = format!("session-{ts_slug}-{collision}-{short_id}.jsonl");
            collision += 1;
        }
        let file = chats_dir.join(filename);

        let mut outputs_by_call: HashMap<&str, &Output> = HashMap::new();
        for row in &src.rows {
            for o in &row.outputs {
                outputs_by_call.insert(o.id.as_str(), o);
            }
        }

        let mut lines = Vec::with_capacity(src.rows.len() + 1);
        lines.push(json!({
            "sessionId": id,
            "projectHash": project_hash,
            "startTime": storage::iso(src.created.or(Some(now_ms))),
            "lastUpdated": storage::iso(Some(now_ms)),
            "kind": "main",
            "directories": [&src.cwd],
            "summary": title,
        }));

        for row in &src.rows {
            let msg_ts = storage::iso(row.ts.or(Some(now_ms)));
            if row.role == "assistant" {
                let mut tool_calls = Vec::with_capacity(row.calls.len());
                for call in &row.calls {
                    let args_obj = serde_json::from_str::<Value>(&call.args)
                        .ok()
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({ "input": call.args }));
                    let (status, result_val) = match outputs_by_call.get(call.id.as_str()) {
                        Some(out) if out.error => (
                            "error",
                            json!([{
                                "functionResponse": {
                                    "id": call.id,
                                    "name": call.name,
                                    "response": { "error": out.text }
                                }
                            }]),
                        ),
                        Some(out) => (
                            "success",
                            json!([{
                                "functionResponse": {
                                    "id": call.id,
                                    "name": call.name,
                                    "response": { "output": out.text }
                                }
                            }]),
                        ),
                        None => ("error", Value::Null),
                    };
                    tool_calls.push(json!({
                        "id": call.id,
                        "name": call.name,
                        "args": args_obj,
                        "result": result_val,
                        "status": status,
                        "timestamp": msg_ts,
                    }));
                }
                let mut record = json!({
                    "id": Uuid::new_v4().to_string(),
                    "timestamp": msg_ts,
                    "type": "gemini",
                    "content": row.text,
                });
                if !tool_calls.is_empty() {
                    record["toolCalls"] = Value::Array(tool_calls);
                }
                lines.push(record);
            } else if !row.text.trim().is_empty() {
                lines.push(json!({
                    "id": Uuid::new_v4().to_string(),
                    "timestamp": msg_ts,
                    "type": "user",
                    "content": [{ "text": row.text }],
                }));
            }
        }

        storage::write_new(&file, &lines)?;
        file
    } else {
        let meta = baseline
            .iter()
            .find(|v| v["type"] == "session_meta")
            .map(|v| &v["payload"]);
        let field = |key: &str, fallback: &str| -> String {
            meta.and_then(|v| v[key].as_str())
                .unwrap_or(fallback)
                .into()
        };
        let originator = field("originator", "codex-tui");
        let version = field("cli_version", "0.163.0");

        let config: toml::Value = toml::from_str(
            &fs::read_to_string(roots.codex.join("config.toml")).unwrap_or_default(),
        )
        .unwrap_or(toml::Value::Table(Default::default()));
        let model_provider = config
            .get("model_provider")
            .and_then(toml::Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| field("model_provider", "openai"));
        let model = config
            .get("model")
            .and_then(toml::Value::as_str)
            .or_else(|| {
                baseline
                    .iter()
                    .find(|v| v["type"] == "turn_context")
                    .and_then(|v| v["payload"]["model"].as_str())
            })
            .unwrap_or("gpt-6.1-sol");
        let (approval_policy, sandbox_policy) = default_codex_policies(&baseline, &config);
        let sandbox_policy_str = sandbox_policy.to_string();
        let now = Local::now();
        let file = roots
            .codex
            .join("sessions")
            .join(now.format("%Y/%m/%d").to_string())
            .join(format!(
                "rollout-{}-{id}.jsonl",
                now.format("%Y-%m-%dT%H-%M-%S")
            ));
        let mut lines = vec![];
        stamp(
            &mut lines,
            "session_meta",
            json!({"id":id,"session_id":id,"timestamp":storage::iso(src.created),"cwd":src.cwd,"originator":originator,"cli_version":version,"source":"cli","thread_source":"user","model_provider":model_provider}),
            src.created,
        );
        for row in &src.rows {
            for o in &row.outputs {
                stamp(
                    &mut lines,
                    "response_item",
                    json!({"type":"function_call_output","call_id":o.id,"output":o.text}),
                    row.ts,
                );
            }
            if !row.text.trim().is_empty() {
                if row.role == "user" {
                    stamp(
                        &mut lines,
                        "turn_context",
                        json!({"turn_id":Uuid::new_v4().to_string(),"cwd":src.cwd,"approval_policy":approval_policy,"sandbox_policy":sandbox_policy,"model":model,"effort":"medium"}),
                        row.ts,
                    );
                }
                stamp(
                    &mut lines,
                    "response_item",
                    json!({"type":"message","role":row.role,"content":[{"type":if row.role=="user"{"input_text"}else{"output_text"},"text":row.text}],"status":"completed"}),
                    row.ts,
                );
            }
            for c in &row.calls {
                stamp(
                    &mut lines,
                    "response_item",
                    json!({"type":"function_call","name":c.name,"arguments":c.args,"call_id":c.id,"status":"completed"}),
                    row.ts,
                );
            }
        }
        storage::write_new(&file, &lines)?;
        let first = src
            .rows
            .iter()
            .find(|r| r.role == "user" && !r.text.trim().is_empty())
            .map(|r| storage::truncate(&r.text, 240))
            .unwrap_or_default();
        register_codex_copy(
            roots,
            &CodexCopyMeta {
                id: &id,
                file: &file,
                cwd: &src.cwd,
                title: &title,
                first_user_message: &first,
                originator: &originator,
                version: &version,
                model_provider: &model_provider,
                model,
                approval_mode: &approval_policy,
                sandbox_policy_json: &sandbox_policy_str,
                now_ms,
            },
            &mut src.warnings,
        )?;
        file
    };
    Ok(json!({
        "ok": true,
        "newSessionId": id,
        "newSourcePath": file_path.to_string_lossy(),
        "newTitle": title,
        "projectDir": src.cwd,
        "targetProvider": target,
        "resumeCommand": target.command(&id),
        "warnings": src.warnings,
    }))
}
