//! One stdio connection per pane. Only correlate replies to a request made
//! here. Never forward stderr, history, tool output, reasoning or other threads.
use super::super::claude_hook::{Control, Decision, Turn};
use super::super::PtyEvent;
use super::prompt::{self, Pending};
use super::InlineImage;
use crate::model::{Provider, Result};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::mpsc::SyncSender, time::Duration};
use tauri::ipc::Channel;
use uuid::Uuid;

const STALE: &str = "请求已处理、已过期或不属于当前会话。";
const BUSY: &str = "会话尚未就绪或上一轮还未结束。";
const SETUP: &str = "无法建立会话，请在本机检查 CLI 版本、登录状态、项目权限和历史记录。";
const INTERRUPTED: &str = "本轮已中断。";
const FAILED: &str = "本轮未完成，请在本机检查登录、额度、网络和项目权限。";
const UNSUPPORTED: &str = "有请求不支持安全确认，已拒绝。请在本机原生 CLI 中处理。";

// A remote excerpt can be paged in the paired chat. Keep the ending of long
// responses (often the conclusion), never accumulate an unbounded transcript.
const REPLY_BYTES: usize = 64 * 1024;
const DISPLAY_BYTES: usize = 256 * 1024;
fn bounded_reply(body: &str, limit: usize) -> String {
    if body.len() <= limit {
        return body.to_owned();
    }
    let mut left = limit / 2 - 32;
    let mut right = body.len() - left;
    while !body.is_char_boundary(left) {
        left -= 1;
    }
    while !body.is_char_boundary(right) {
        right += 1;
    }
    format!(
        "{}\n[中间部分超出长度上限]\n{}",
        &body[..left],
        &body[right..]
    )
}

struct Active {
    key: String,
    remote: Option<Turn>,
    request: u64,
    turn_id: Option<String>,
    pending: HashMap<String, Pending>,
    follow_up: Vec<Value>,
    response: String,
    stopped: bool,
    rejected: bool,
}

pub(super) struct Session {
    provider: Provider,
    cwd: String,
    resume: Option<String>,
    fork: bool,
    pub id: Option<String>,
    active: Option<Active>,
    gemini_command_title: bool,
    gemini_images: bool,
    next: u64,
    tx: SyncSender<Value>,
    ui: Channel<PtyEvent>,
}
impl Session {
    pub fn new(
        provider: Provider,
        cwd: String,
        resume: Option<String>,
        fork: bool,
        tx: SyncSender<Value>,
        ui: Channel<PtyEvent>,
    ) -> Result<Self> {
        let s = Self {
            provider,
            cwd,
            resume,
            fork,
            id: None,
            active: None,
            gemini_command_title: false,
            gemini_images: false,
            next: 3,
            tx,
            ui,
        };
        let params = if s.codex() {
            json!({"clientInfo":{"name":"session_manager","title":"Session Manager","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}})
        } else {
            json!({"protocolVersion":1,"clientCapabilities":{}})
        };
        s.send(json!({"id":1,"method":"initialize","params":params}))?;
        Ok(s)
    }
    fn codex(&self) -> bool {
        self.provider == Provider::Codex
    }
    fn emit(&self, event: Value) {
        let _ = self.ui.send(PtyEvent::Agent { event });
    }
    fn send(&self, mut v: Value) -> Result<()> {
        v["jsonrpc"] = json!("2.0");
        self.tx.try_send(v).map_err(|_| "CLI 已断开或繁忙".into())
    }
    fn open(&self) -> Result<()> {
        let mut params = json!({"cwd":self.cwd});
        let method = if self.codex() {
            self.send(json!({"method":"initialized","params":{}}))?;
            params["excludeTurns"] = json!(true);
            if let Some(id) = &self.resume {
                params["threadId"] = json!(id);
                if self.fork {
                    "thread/fork"
                } else {
                    "thread/resume"
                }
            } else {
                "thread/start"
            }
        } else {
            params["mcpServers"] = json!([]);
            if let Some(id) = &self.resume {
                params["sessionId"] = json!(id);
                "session/load"
            } else {
                "session/new"
            }
        };
        self.send(json!({"id":2,"method":method,"params":params}))
    }
    fn ready(&mut self, r: &Value) -> Result<()> {
        let id = if self.codex() {
            let cwd = r["cwd"]
                .as_str()
                .or_else(|| r["thread"]["cwd"].as_str())
                .ok_or(SETUP)?;
            if !same_file::is_same_file(cwd, &self.cwd).unwrap_or(false) {
                return Err(SETUP.into());
            }
            r["thread"]["id"].as_str()
        } else {
            r["sessionId"].as_str().or(self.resume.as_deref())
        }
        .ok_or(SETUP)?;
        if Uuid::parse_str(id).is_err()
            || self
                .resume
                .as_ref()
                .is_some_and(|prev| (prev == id) == self.fork)
        {
            return Err(SETUP.into());
        }
        self.id = Some(id.to_owned());
        self.emit(json!({"kind":"ready","sessionId":id}));
        Ok(())
    }
    pub fn submit(
        &mut self,
        text: &str,
        image: Option<InlineImage>,
        remote: Option<Turn>,
    ) -> Result<()> {
        let id = self.id.as_ref().ok_or(BUSY)?;
        if self.active.is_some() {
            return Err(BUSY.into());
        }
        let mut parts = vec![json!({"type":"text","text":text})];
        if let Some(image) = image {
            let mut part = json!({"type":"image"});
            if self.codex() {
                part["url"] = Value::String(format!("data:{};base64,{}", image.mime, image.data));
            } else if self.gemini_images {
                part["mimeType"] = json!(image.mime);
                part["data"] = Value::String(image.data);
            } else {
                return Err("[image]当前 Gemini CLI 不支持图片，请升级后重试。".into());
            }
            parts.push(part);
        }
        let request = self.next;
        self.next += 1;
        let (method, params, field) = if self.codex() {
            ("turn/start", json!({"threadId":id}), "input")
        } else {
            ("session/prompt", json!({"sessionId":id}), "prompt")
        };
        let mut command = json!({"id":request,"method":method,"params":params});
        command["params"][field] = Value::Array(parts);
        self.send(command)?;
        let key = remote
            .as_ref()
            .map(|t| t.key.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        self.emit(json!({"kind":"start","turn":key,"text":text,"remote":remote.is_some()}));
        self.active = Some(Active {
            key,
            request,
            remote,
            turn_id: None,
            pending: HashMap::new(),
            follow_up: Vec::new(),
            response: String::new(),
            stopped: false,
            rejected: false,
        });
        Ok(())
    }
    fn finish(&mut self, err: Option<&str>) {
        let Some(mut a) = self.active.take() else {
            return;
        };
        // An interrupt request may race with normal completion or failure.
        // Only the protocol's actual outcome can confirm a cancellation.
        let mut body = err.unwrap_or(&a.response).trim().to_string();
        if a.rejected {
            body = format!("{UNSUPPORTED}\n{body}")
        }
        let failed = err.is_some() || a.rejected;
        let cancelled = err == Some(INTERRUPTED);
        for id in a.pending.keys() {
            if let Some(t) = a.remote.as_ref().filter(|t| t.allow_prompts) {
                let _ = t.events.send(json!({"id":id}));
            }
        }
        if let Some(t) = a.remote.take() {
            let text = if t.preview {
                bounded_reply(&body, REPLY_BYTES)
            } else {
                String::new()
            };
            let mut result = json!({"failed":failed,"body":text});
            if cancelled {
                result["cancelled"] = json!(true);
            }
            if t.preview && body.len() > REPLY_BYTES {
                result["truncated"] = json!(true);
            }
            let _ = t.events.send(json!({"result":result}));
        }
        self.emit(json!({"kind":"end","failed":failed,"cancelled":cancelled,"body":body}));
    }
    pub fn control(&mut self, link: Option<&str>, action: Control) -> Result<()> {
        let a = self.active.as_ref().ok_or(STALE)?;
        if link.is_some() && link != a.remote.as_ref().map(|t| t.link.as_str()) {
            return Err(STALE.into());
        }
        match action {
            Control::Escape { turn: Some(turn) } if turn == a.key => self.stop(),
            Control::Finish { turn } if turn == a.key => {
                self.active.as_mut().unwrap().remote = None;
                Ok(())
            }
            Control::Answer { turn, id, decision } if turn == a.key && !a.stopped => {
                if link.is_some() && !a.remote.as_ref().is_some_and(|t| t.allow_prompts) {
                    return Err(STALE.into());
                }
                let p = a
                    .pending
                    .get(&id)
                    .filter(|p| link.is_none() || p.start.elapsed() < Duration::from_secs(300))
                    .ok_or(STALE)?;
                let cancel = matches!(decision, Decision::Cancel {});
                let response = p.response(&decision)?;
                if p.rpc_id.is_null() {
                    if cancel {
                        return self.stop();
                    }
                    let Decision::Answers { values } = decision else {
                        return Err(STALE.into());
                    };
                    return self.continue_with_answers(&id, values);
                }
                self.send(json!({"id":p.rpc_id,"result":response}))?;
                self.remove(&id);
                if cancel {
                    self.stop()?
                }
                Ok(())
            }
            _ => Err(STALE.into()),
        }
    }
    // Async questions do not block the model. Wait for turn/completed before
    // offering a continuation. Keep the same pane, receipt and turn key, so
    // replies cannot be redirected by a later switch in the Feishu chat.
    fn continue_with_answers(&mut self, id: &str, values: Vec<String>) -> Result<()> {
        let text = format!("用户按问题顺序回答\n{}", json!(values));
        if !super::valid_remote_text(&text) {
            return Err("回答超过 8 KB，请精简内容。".into());
        }
        let request = self.next;
        self.send(json!({"id":request,"method":"turn/start","params":{
            "threadId":self.id,"input":[{"type":"text","text":text}]
        }}))?;
        self.next += 1;
        self.remove(id);
        let a = self.active.as_mut().ok_or(STALE)?;
        a.request = request;
        a.response.clear();
        Ok(())
    }
    fn stop(&mut self) -> Result<()> {
        let a = self.active.as_ref().ok_or(STALE)?;
        if a.stopped {
            return Err(STALE.into());
        }
        if a.pending.values().any(|p| p.rpc_id.is_null()) {
            self.finish(Some(INTERRUPTED));
            return Ok(());
        }
        if self.codex() {
            if let Some(turn) = &a.turn_id {
                self.send(json!({"id":self.next,"method":"turn/interrupt","params":{"threadId":self.id,"turnId":turn}}))?;
                self.next += 1;
            }
        } else {
            self.send(json!({"method":"session/cancel","params":{"sessionId":self.id}}))?;
        }
        // ACP may not unblock a permission request on session/cancel alone.
        for id in a.pending.keys().cloned().collect::<Vec<_>>() {
            if !self.codex() {
                let req = &self.active.as_ref().ok_or(STALE)?.pending[&id];
                self.send(json!({"id":req.rpc_id,"result":req.response(&Decision::Cancel{})?}))?;
            }
            self.remove(&id)
        }
        self.active.as_mut().unwrap().stopped = true;
        Ok(())
    }
    fn remove(&mut self, id: &str) {
        if let Some(a) = &mut self.active {
            if a.pending.remove(id).is_none() {
                return;
            }
            if let Some(t) = a.remote.as_ref().filter(|t| t.allow_prompts) {
                let _ = t.events.send(json!({"id":id}));
            }
            self.emit(json!({"kind":"resolve","id":id}));
        }
    }
    fn present(&mut self, req: Pending) -> Result<()> {
        let id = Uuid::new_v4().to_string();
        self.emit(json!({"kind":"prompt","id":id,"prompt":req.card}));
        let a = self.active.as_mut().ok_or(STALE)?;
        if let Some(t) = a.remote.as_ref().filter(|t| t.allow_prompts) {
            let _ = t.events.send(json!({"id":id,"prompt":req.card}));
        }
        a.pending.insert(id, req);
        Ok(())
    }
    fn ask(&mut self, rpc_id: &Value, method: &str, p: &Value) -> Result<()> {
        let valid = self.active.as_ref().is_some_and(|a| {
            !a.stopped
                && a.pending.len() < 6
                && !a.pending.values().any(|req| req.rpc_id == *rpc_id)
                && if self.codex() {
                    p["threadId"] == self.id.as_deref().unwrap_or_default()
                        && a.turn_id.is_some()
                        && p["turnId"].as_str() == a.turn_id.as_deref()
                } else {
                    p["sessionId"] == self.id.as_deref().unwrap_or_default()
                }
        });
        let info = if valid {
            match (self.provider, method) {
                (Provider::Codex, "item/commandExecution/requestApproval") => {
                    prompt::command(p, &self.cwd)
                }
                (Provider::Codex, "item/tool/requestUserInput") => prompt::questions(p, &self.cwd),
                (Provider::Gemini, "session/request_permission") => {
                    prompt::gemini(p, &self.cwd, self.gemini_command_title)
                }
                _ => None,
            }
        } else {
            None
        };
        if let Some(info) = info {
            return self.present(Pending::new(rpc_id.clone(), info));
        }
        // Never synthesize a grant for an unknown action or borrow a decision
        // from another pane. Return only the protocol's negative response.
        if valid {
            self.active.as_mut().unwrap().rejected = true
        }
        let result =
            match method {
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                    json!({"decision":"decline"})
                }
                "item/permissions/requestApproval" => json!({"permissions":{}}),
                "item/tool/requestUserInput" => json!({"answers":{}}),
                "session/request_permission" => json!({"outcome":{"outcome":"cancelled"}}),
                _ => return self.send(
                    json!({"id":rpc_id,"error":{"code":-32601,"message":"Unsupported request"}}),
                ),
            };
        self.send(json!({"id":rpc_id,"result":result}))
    }
    pub fn read(&mut self, v: Value) -> Result<()> {
        let p = &v["params"];
        let m = v["method"].as_str().unwrap_or_default();
        if !m.is_empty() && !v["id"].is_null() {
            return self.ask(&v["id"], m, p);
        }
        if let Some(id) = v["id"].as_u64() {
            if self.id.is_none() {
                if !v["error"].is_null() || v.get("result").is_none() {
                    return Err(SETUP.into());
                }
                return match id {
                    1 => {
                        let info = &v["result"]["agentInfo"];
                        self.gemini_command_title =
                            info["name"] == "gemini-cli" && info["version"] == "0.74.1";
                        self.gemini_images =
                            v["result"]["agentCapabilities"]["promptCapabilities"]["image"] == true;
                        self.open()
                    }
                    2 => self.ready(&v["result"]),
                    _ => Ok(()),
                };
            }
            if self.active.as_ref().is_none_or(|a| a.request != id) {
                return Ok(());
            }
            let r = &v["result"];
            if !v["error"].is_null() {
                self.finish(Some(FAILED))
            } else if self.codex() {
                let a = self.active.as_mut().unwrap();
                a.turn_id = Some(r["turn"]["id"].as_str().ok_or(FAILED)?.to_string());
                if a.stopped {
                    a.stopped = false;
                    self.stop()?
                }
            } else {
                let err = match r["stopReason"].as_str() {
                    Some("end_turn") => None,
                    Some("cancelled") => Some(INTERRUPTED),
                    _ => Some(FAILED),
                };
                self.finish(err);
            }
            return Ok(());
        }
        let codex = self.codex();
        let (Some(sid), Some(a)) = (&self.id, &mut self.active) else {
            return Ok(());
        };
        if !codex {
            if m == "session/update" && p["sessionId"] == *sid {
                let u = &p["update"];
                if u["sessionUpdate"] == "agent_message_chunk" && u["content"]["type"] == "text" {
                    let text = u["content"]["text"].as_str().unwrap_or_default();
                    a.response.push_str(text);
                    if a.response.len() > DISPLAY_BYTES {
                        // Leave space for later chunks without reallocating for every token.
                        a.response = bounded_reply(&a.response, DISPLAY_BYTES * 3 / 4);
                    }
                } else if u["sessionUpdate"] == "tool_call" {
                    a.response.clear()
                }
            }
            return Ok(());
        }
        if p["threadId"] != *sid || a.turn_id.is_none() {
            return Ok(());
        }
        if m == "serverRequest/resolved" && !p["requestId"].is_null() {
            if let Some((id, _)) = a
                .pending
                .iter()
                .find(|(_, req)| req.rpc_id == p["requestId"])
            {
                let id = id.clone();
                self.remove(&id);
            }
        } else if m == "item/completed" && p["turnId"].as_str() == a.turn_id.as_deref() {
            let item = &p["item"];
            if item["type"] == "agentMessage"
                && (item["phase"].is_null() || item["phase"] == "final_answer")
                && (item["display"].is_null() || item["display"]["mode"] == "show")
            {
                if let Some(qs) = item["questions"].as_array().filter(|qs| !qs.is_empty()) {
                    if qs.len() + a.follow_up.len() <= 4
                        && item["questions"].to_string().len() <= 7200
                    {
                        a.follow_up.extend(qs.iter().cloned());
                    } else {
                        a.rejected = true;
                    }
                } else if let Some(text) = item["text"].as_str().filter(|s| !s.trim().is_empty()) {
                    // Some builds emit an empty final message after an async one.
                    a.response = bounded_reply(text, DISPLAY_BYTES);
                }
            }
        } else if m == "turn/completed" && p["turn"]["id"].as_str() == a.turn_id.as_deref() {
            if !a.follow_up.is_empty()
                && !a.rejected
                && !a.stopped
                && p["turn"]["status"] == "completed"
            {
                if let Some(req) = prompt::follow_up(&a.follow_up, &self.cwd) {
                    a.follow_up.clear();
                    a.turn_id = None;
                    for id in a.pending.keys().cloned().collect::<Vec<_>>() {
                        self.remove(&id);
                    }
                    return self.present(req);
                }
                a.rejected = true;
            }
            self.finish(match p["turn"]["status"].as_str() {
                Some("completed") => None,
                Some("interrupted") => Some(INTERRUPTED),
                _ => Some(FAILED),
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod reply_tests {
    use super::*;

    #[test]
    fn both_limits_preserve_utf8_and_the_conclusion() {
        let body = format!("开头{}结论", "🍎".repeat(DISPLAY_BYTES / 4));
        let display = bounded_reply(&body, DISPLAY_BYTES);
        let remote = bounded_reply(&display, REPLY_BYTES);
        assert!(display.len() <= DISPLAY_BYTES);
        assert!(remote.len() <= REPLY_BYTES);
        assert!(remote.starts_with("开头"));
        assert!(remote.contains("中间部分超出"));
        assert!(remote.ends_with("结论"));
        assert_eq!(bounded_reply("正常", REPLY_BYTES), "正常");
    }
}
