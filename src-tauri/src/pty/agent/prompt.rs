//! Narrow, reversible decisions only. No raw request, proposed policy or
//! untrusted option id is ever returned by the renderer.
use super::super::claude_hook::{sensitive, Decision};
use crate::model::Result;
use serde_json::{json, Value};
use std::time::Instant;

pub(super) enum Kind {
    Command,
    Questions(Vec<String>),
    Gemini,
}
pub(super) struct Pending {
    pub rpc_id: Value,
    pub start: Instant,
    pub card: Value,
    kind: Kind,
}
fn safe(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 1600 && !sensitive(s) && !s.chars().any(|c| {
        (c.is_control() && c != '\n')
            || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200b}'..='\u{200f}')
    })
}

pub(super) fn command(params: &Value, cwd: &str) -> Option<(Kind, Value)> {
    if params["cwd"] != cwd
        || !safe(cwd)
        || (!params["kind"].is_null() && params["kind"] != "command")
        || !params["networkApprovalContext"].is_null()
        || !params["additionalPermissions"].is_null()
        || params["availableDecisions"].as_array().is_some_and(|list| {
            !list.iter().any(|v| v == "accept") || !list.iter().any(|v| v == "decline")
        })
    {
        return None;
    }
    let details = params["command"].as_str()?;
    if !safe(details) {
        return None;
    }
    Some((
        Kind::Command,
        json!({"kind":"permission","tool":"Codex · 执行命令","details":details,"cwd":cwd}),
    ))
}

pub(super) fn questions(params: &Value, cwd: &str) -> Option<(Kind, Value)> {
    let mut ids = Vec::new();
    let mut items = Vec::new();
    for q in params["questions"].as_array()? {
        let id = q["id"].as_str()?.to_owned();
        if id.is_empty() || ids.contains(&id) || q["isSecret"] != false {
            return None;
        }
        ids.push(id);
        let options = if q["options"].is_null() {
            json!([])
        } else {
            q["options"].clone()
        };
        items.push(json!({"question":q["question"],"options":options,"custom":q["isOther"]==true || options==json!([])}));
    }
    if !(1..=4).contains(&items.len()) || sensitive(&json!(items).to_string()) {
        return None;
    }
    let mut seen = std::collections::HashSet::new();
    for q in &items {
        let text = q["question"].as_str()?;
        let opts = q["options"].as_array()?;
        if !safe(text) || !seen.insert(text) || opts.len() > 4 {
            return None;
        }
        let mut labels = std::collections::HashSet::new();
        for opt in opts {
            let label = opt["label"].as_str()?;
            if !safe(label)
                || !labels.insert(label)
                || opt["description"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && !safe(s))
            {
                return None;
            }
        }
    }
    if !safe(cwd) || json!(items).to_string().len() > 7200 {
        return None;
    }
    Some((
        Kind::Questions(ids),
        json!({"kind":"question","questions":items}),
    ))
}

// Codex also publishes questions as asynchronous agent messages. Unlike
// requestUserInput these have no RPC to answer. Reuse the validation and the
// UI of normal questions, but keep the continuation local to this turn.
pub(super) fn follow_up(items: &[Value], cwd: &str) -> Option<Pending> {
    let mut rows = Vec::new();
    for (index, q) in items.iter().enumerate() {
        if !q["isSecret"].is_null() && q["isSecret"] != false {
            return None;
        }
        let mut options = Vec::new();
        if !q["options"].is_null() {
            for label in q["options"].as_array()? {
                options.push(json!({"label":label.as_str()?}));
            }
        }
        rows.push(json!({"id":index.to_string(),"question":q["title"],"isSecret":false,"isOther":true,"options":options}));
    }
    Some(Pending::new(
        Value::Null,
        questions(&json!({"questions":rows}), cwd)?,
    ))
}

pub(super) fn gemini(params: &Value, cwd: &str, verified_title: bool) -> Option<(Kind, Value)> {
    let options = params["options"].as_array()?;
    let once = |kind: &str, id: &str| {
        options.iter().filter(|v| v["optionId"] == id).count() == 1
            && options
                .iter()
                .any(|v| v["kind"] == kind && v["optionId"] == id)
    };
    if !once("allow_once", "proceed_once") || !once("reject_once", "cancel") || !safe(cwd) {
        return None;
    }
    let call = &params["toolCall"];
    if !call["_meta"]["gemini-cli"]["mcp"].is_null() {
        return None;
    }
    let content = call["content"].as_array()?;
    let (tool, details) = match call["kind"].as_str()? {
        "edit" => {
            let mut diffs = content.iter().filter(|v| v["type"] == "diff");
            let diff = diffs.next()?;
            if diffs.next().is_some() {
                return None;
            }
            let path = diff["path"].as_str()?;
            let old = diff["oldText"].as_str()?;
            let new = diff["newText"].as_str()?;
            (
                "Gemini · 修改文件",
                format!("{path}\n原文\n{old}\n替换为\n{new}"),
            )
        }
        // Gemini CLI 0.74.1 exposes the exact command via getDisplayTitle
        // only for the built-in shell tool. Other clients need raw input.
        "execute"
            if call["toolCallId"]
                .as_str()?
                .starts_with("run_shell_command__") =>
        {
            let command = match call["rawInput"].as_object() {
                Some(input) => input.get("command")?.as_str()?,
                None if verified_title => call["title"].as_str()?,
                None => return None,
            };
            let info = content.first()?["content"]["text"].as_str()?;
            if !info.starts_with(&format!("[current working directory {cwd}]"))
                || info.contains("[background]")
                || content.len() != 1
                || !safe(command)
            {
                return None;
            }
            ("Gemini · 执行命令", command.to_owned())
        }
        "read" if call["toolCallId"].as_str()?.starts_with("resolve-prompt-") => (
            "Gemini · 读取附件",
            call["title"]
                .as_str()?
                .strip_prefix("Allow access to absolute path: ")?
                .to_string(),
        ),
        _ => return None,
    };
    if !safe(&details) {
        return None;
    }
    Some((
        Kind::Gemini,
        json!({"kind":"permission","tool":tool,"details":details,"cwd":cwd}),
    ))
}

impl Pending {
    pub fn new(id: Value, (kind, card): (Kind, Value)) -> Self {
        Self {
            rpc_id: id,
            kind,
            card,
            start: Instant::now(),
        }
    }
    pub fn response(&self, decision: &Decision) -> Result<Value> {
        use Decision::*;
        Ok(match (&self.kind, decision) {
            (Kind::Command, Allow {}) => json!({"decision":"accept"}),
            (Kind::Command, Deny {}) => json!({"decision":"decline"}),
            (Kind::Command, Cancel {}) => json!({"decision":"cancel"}),
            (Kind::Gemini, Allow {}) => {
                json!({"outcome":{"outcome":"selected","optionId":"proceed_once"}})
            }
            (Kind::Gemini, Deny {}) => {
                json!({"outcome":{"outcome":"selected","optionId":"cancel"}})
            }
            (Kind::Gemini, Cancel {}) => json!({"outcome":{"outcome":"cancelled"}}),
            (Kind::Questions(_), Cancel {}) => json!({"answers":{}}),
            (Kind::Questions(ids), Answers { values }) if values.len() == ids.len() => {
                let mut answers = serde_json::Map::new();
                for (i, (id, text)) in ids.iter().zip(values).enumerate() {
                    let question = &self.card["questions"][i];
                    if text.trim().is_empty()
                        || text.len() > 4096
                        || text.chars().any(|c| c.is_control() && c != '\n')
                        || (question["custom"] != true
                            && !question["options"]
                                .as_array()
                                .is_some_and(|opts| opts.iter().any(|v| v["label"] == *text)))
                    {
                        return Err("请核对回答和可用选项".into());
                    }
                    answers.insert(id.clone(), json!({"answers":[text]}));
                }
                json!({"answers":answers})
            }
            _ => return Err("不支持该操作".into()),
        })
    }
}
