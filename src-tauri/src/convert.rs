mod duplicate;
mod source;
mod target;
mod tools;

use crate::model::{ConvertArgs, Provider, Result};
use crate::storage::{self, Roots};
use chrono::{Local, Utc};
use serde_json::{json, Value};
use source::read;
use std::collections::HashMap;
use std::fs;
use target::{
    default_codex_policies, latest_headers, mint_codex_uuid, register_codex_copy,
    resolve_claude_project_dir, stamp, CodexCopyMeta,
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
    // Only a same-provider copy can replay the original message blocks.
    native: Option<Value>,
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
            native: None,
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

pub fn convert(roots: &Roots, args: &ConvertArgs) -> Result<Value> {
    convert_with_known_dirs(roots, args, &[])
}

pub fn convert_with_known_dirs(
    roots: &Roots,
    args: &ConvertArgs,
    known_dirs: &[String],
) -> Result<Value> {
    let source = roots.verify(args.provider_id, &args.source_path, Some(&args.session_id))?;
    let revision = || {
        fs::metadata(&source)
            .map(|meta| crate::sessions::content_revision(&meta))
            .map_err(|err| err.to_string())
    };
    let original = revision()?;
    if args
        .content_revision
        .as_ref()
        .is_some_and(|selected| selected != &original)
    {
        return Err("源会话已变化，请刷新列表并重新选择".into());
    }
    let duplicate = args.target_provider == Some(args.provider_id);
    let mut src = if duplicate {
        duplicate::read(roots, &source, args, known_dirs)?
    } else {
        read(roots, &source, args.provider_id, known_dirs)?
    };
    // Large transcripts may change (including a rollback) while we decode
    // the source or prepare the destination. Never publish a mixed snapshot.
    let verify_source = || -> Result<()> {
        if revision()? != original
            || roots.verify(args.provider_id, &args.source_path, Some(&args.session_id))? != source
        {
            return Err("源会话在创建副本时发生变化，请稍后重试".into());
        }
        Ok(())
    };
    let target = match args.target_provider {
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
    let title = if duplicate {
        duplicate::title(raw_base)
    } else {
        format!("{} ⟲自{label}", storage::truncate(clean_base, 120))
    };
    let baseline = if target == Provider::Gemini {
        Vec::new()
    } else if duplicate {
        storage::head(&source, 40)?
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
        for row in &mut src.rows {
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
            let message = if let Some(native) = row.native.take() {
                native
            } else if row.role == "assistant" {
                json!({"id":format!("msg_{}",Uuid::new_v4().simple()),"type":"message","role":"assistant","model":model,"content":blocks,"stop_reason":if row.calls.is_empty(){"end_turn"}else{"tool_use"},"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}})
            } else {
                json!({"role":"user","content":blocks})
            };
            let uid = Uuid::new_v4().to_string();
            lines.push(json!({"parentUuid":parent,"uuid":uid,"isSidechain":false,"type":row.role,"message":message,"timestamp":storage::iso(row.ts),"cwd":src.cwd,"sessionId":id,"version":version,"gitBranch":"HEAD","userType":"external"}));
            parent = Some(uid);
        }
        lines.push(json!({"type":"custom-title","customTitle":title,"sessionId":id}));
        verify_source()?;
        storage::write_new(&file, &lines)?;
        file
    } else if target == Provider::Gemini {
        let mut outputs_by_call = HashMap::new();
        for row in &mut src.rows {
            for o in row.outputs.drain(..) {
                outputs_by_call.insert(o.id.clone(), o);
            }
        }

        let mut lines = Vec::with_capacity(src.rows.len() + 1);
        lines.push(json!({
            "sessionId": id,
            "startTime": storage::iso(src.created.or(Some(now_ms))),
            "lastUpdated": storage::iso(Some(now_ms)),
            "kind": "main",
            "directories": [&src.cwd],
            "summary": title,
        }));

        for row in &mut src.rows {
            let msg_ts = storage::iso(row.ts.or(Some(now_ms)));
            if let Some(mut native) = row.native.take() {
                native["id"] = json!(Uuid::new_v4().to_string());
                lines.push(native);
                continue;
            }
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

        verify_source()?;
        crate::gemini::write_project_chat(&roots.gemini, &src.cwd, &id, &mut lines)?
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
        let (approval_policy, sandbox_policy) =
            default_codex_policies(if duplicate { &[] } else { &baseline }, &config);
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
        for row in &mut src.rows {
            if row.role == "compacted" || row.role == "tool" {
                let kind = if row.role == "compacted" {
                    "compacted"
                } else {
                    "response_item"
                };
                if let Some(native) = row.native.take() {
                    stamp(&mut lines, kind, native, row.ts);
                }
                continue;
            }
            for o in &row.outputs {
                stamp(
                    &mut lines,
                    "response_item",
                    json!({"type":"function_call_output","call_id":o.id,"output":o.text}),
                    row.ts,
                );
            }
            if row.native.is_some() || !row.text.trim().is_empty() {
                if row.role == "user" {
                    stamp(
                        &mut lines,
                        "turn_context",
                        json!({"turn_id":Uuid::new_v4().to_string(),"cwd":src.cwd,"approval_policy":approval_policy,"sandbox_policy":sandbox_policy,"model":model,"effort":"medium"}),
                        row.ts,
                    );
                }
                // Codex hydrates visible turns from event_msg, but reconstructs model
                // context from response_item. Keep both views in source order.
                let event = if row.role == "user" {
                    let images = duplicate::codex_images(row.native.as_ref());
                    json!({"type":"user_message","message":row.text,"images":images,"local_images":[],"text_elements":[]})
                } else {
                    json!({"type":"agent_message","message":row.text})
                };
                stamp(&mut lines, "event_msg", event, row.ts);
                stamp(
                    &mut lines,
                    "response_item",
                    row.native.take().unwrap_or_else(|| json!({"type":"message","role":row.role,"content":[{"type":if row.role=="user"{"input_text"}else{"output_text"},"text":row.text}],"status":"completed"})),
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
        verify_source()?;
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
