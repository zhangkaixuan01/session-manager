//! Per-pane Claude Code hooks. Nothing is installed in the user's settings.
//! Each remote Enter owns a fresh event channel, including for repeated prompts.
mod reply;
use crate::model::Result;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
    Request, Response,
};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use tempfile::NamedTempFile;
use tokio::{net::TcpListener, sync::oneshot, task::JoinSet, time::timeout};
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(300);
const STALE: &str = "问题已处理、取消或过期，请查看最新提示。";

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Control {
    Escape {
        turn: Option<String>,
    },
    Finish {
        turn: String,
    },
    Answer {
        turn: String,
        id: String,
        decision: Decision,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Decision {
    Allow {},
    Deny {},
    Cancel {},
    Answers { values: Vec<String> },
}

pub struct Turn {
    pub preview: bool,
    pub allow_prompts: bool,
    pub link: String,
    pub key: String,
    pub events: Channel<Value>,
}

struct Pending {
    start: Instant,
    tool: String,
    input: Value,
    tx: oneshot::Sender<Value>,
}

impl Pending {
    fn decide(&self, decision: Decision) -> Result<Value> {
        let question = self.tool == "AskUserQuestion";
        let result = match decision {
            Decision::Allow {} if !question => json!({"behavior":"allow"}),
            Decision::Deny {} if !question => {
                json!({"behavior":"deny","message":"User declined via Feishu."})
            }
            Decision::Cancel {} => {
                json!({"behavior":"deny","interrupt":true,"message":"User cancelled via Feishu."})
            }
            Decision::Answers { values } if question => {
                let questions = self.input["questions"].as_array().ok_or(STALE)?;
                if values.len() != questions.len() {
                    return Err(STALE.into());
                }
                let mut answers = serde_json::Map::new();
                for (q, value) in questions.iter().zip(values) {
                    if value.trim().is_empty()
                        || value.len() > 4096
                        || value.chars().any(|c| c.is_control() && c != '\n')
                    {
                        return Err("回答内容无效，请重新填写。".into());
                    }
                    answers.insert(
                        q["question"].as_str().ok_or(STALE)?.to_owned(),
                        Value::String(value),
                    );
                }
                let mut updated = self.input.clone();
                updated["answers"] = Value::Object(answers);
                json!({"behavior":"allow","updatedInput":updated})
            }
            _ => return Err(STALE.into()),
        };
        Ok(json!({"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":result}}))
    }
}

#[derive(Default)]
struct State {
    turn: Option<Turn>,
    pending: HashMap<String, Pending>,
    reply: reply::Capture,
}

impl State {
    fn matches(&self, link: &str, turn: &str) -> bool {
        self.turn
            .as_ref()
            .is_some_and(|t| t.link == link && t.key == turn)
    }
    fn answer(&mut self, link: &str, turn: &str, id: &str, decision: Decision) -> Result<()> {
        if !self.matches(link, turn) {
            return Err(STALE.into());
        }
        let pending = self
            .pending
            .get(id)
            .filter(|p| p.start.elapsed() < TTL && !p.tx.is_closed())
            .ok_or(STALE)?;
        let response = pending.decide(decision)?;
        let request = self.pending.remove(id).ok_or(STALE)?;
        request.tx.send(response).map_err(|_| STALE.into())
    }
}

pub struct Hook {
    settings: NamedTempFile,
    task: tauri::async_runtime::JoinHandle<()>,
    state: Arc<Mutex<State>>,
}

impl Drop for Hook {
    fn drop(&mut self) {
        self.arm(None);
        self.task.abort();
    }
}

impl Hook {
    pub fn start(cwd: String) -> std::io::Result<Self> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let route = format!("/{}", Uuid::new_v4().simple());
        let url = format!(
            "http://127.0.0.1:{}{}",
            listener.local_addr()?.port(),
            route
        );
        let mut settings = tempfile::Builder::new()
            .prefix("sm-claude-")
            .suffix(".json")
            .tempfile()?;
        let observe = json!([{"hooks":[{"type":"http","url":url,"timeout":2}]}]);
        serde_json::to_writer(
            &mut settings,
            &json!({
                "hooks":{
                    "UserPromptSubmit":observe,
                    "Stop":observe,
                    "StopFailure":observe,
                    "PermissionRequest":[{"matcher":"AskUserQuestion|Bash|Edit|Write|Read",
                        "hooks":[{"type":"http","url":url,"timeout":310}]}]
                }
            }),
        )?;
        let state = Arc::new(Mutex::new(State::default()));
        let shared = state.clone();
        let task = tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::from_std(listener) else {
                return;
            };
            let mut tasks = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_) = tasks.join_next(), if !tasks.is_empty() => (),
                    conn = listener.accept() => {
                        let Ok((stream, _)) = conn else { break };
                        if tasks.len() < 12 {
                            tasks.spawn(serve(stream, shared.clone(), route.clone(), cwd.clone()));
                        }
                    }
                }
            }
        });
        Ok(Self {
            settings,
            task,
            state,
        })
    }
    pub fn path(&self) -> &std::path::Path {
        self.settings.path()
    }
    pub fn paste(&self, text: &str) {
        if let Ok(mut s) = self.state.lock() {
            s.pending.clear();
            s.turn = None;
            s.reply = reply::Capture::paste(text);
        }
    }
    pub fn arm(&self, turn: Option<Turn>) {
        if let Ok(mut s) = self.state.lock() {
            s.pending.clear();
            s.reply.arm(turn.is_some());
            s.turn = turn;
        }
    }
    pub fn finish(&self, link: &str, turn: &str) {
        if let Ok(mut s) = self.state.lock() {
            if s.matches(link, turn) {
                s.pending.clear();
                s.reply = reply::Capture::default();
                s.turn = None;
            }
        }
    }
    pub fn answer(&self, link: &str, turn: &str, id: &str, decision: Decision) -> Result<()> {
        self.state
            .lock()
            .map_err(|_| STALE)?
            .answer(link, turn, id, decision)
    }
}

async fn serve(
    stream: tokio::net::TcpStream,
    state: Arc<Mutex<State>>,
    route: String,
    cwd: String,
) {
    let service = service_fn(move |req: Request<Incoming>| {
        let ok = req.method() == hyper::Method::POST
            && req.uri().path() == route
            && !req.headers().contains_key("origin");
        let state = state.clone();
        let cwd = cwd.clone();
        async move {
            let body = if ok {
                handle(state, req, &cwd).await
            } else {
                None
            };
            let bytes = Bytes::from(body.unwrap_or_else(|| json!({})).to_string());
            Ok::<_, Infallible>(
                Response::builder()
                    .header("content-type", "application/json")
                    .body(Full::new(bytes))
                    .unwrap(),
            )
        }
    });
    let conn = http1::Builder::new()
        .keep_alive(false)
        .serve_connection(TokioIo::new(stream), service);
    let _ = timeout(Duration::from_secs(308), conn).await;
}

// The service future is dropped when Claude cancels (e.g. a local answer).
// Never keep the corresponding Feishu action alive for the next question.
struct Lease {
    id: String,
    events: Channel<Value>,
    state: Arc<Mutex<State>>,
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut s) = self.state.lock() {
            s.pending.remove(&self.id);
        }
        let _ = self.events.send(json!({"id":self.id}));
    }
}

async fn handle(state: Arc<Mutex<State>>, request: Request<Incoming>, cwd: &str) -> Option<Value> {
    // A slow request must not roll over into the following Feishu turn.
    let owner = state.lock().ok()?.turn.as_ref()?.key.clone();
    let body = timeout(
        Duration::from_secs(3),
        Limited::new(request.into_body(), 1024 * 1024).collect(),
    )
    .await
    .ok()?
    .ok()?
    .to_bytes();
    let data: Value = serde_json::from_slice(&body).ok()?;
    if data["hook_event_name"] != "PermissionRequest" {
        reply::observe(&state, &owner, &data, cwd);
        return None;
    }
    if body.len() > 64 * 1024 {
        return None;
    }
    let prompt = describe(&data, cwd)?;
    let (tx, rx) = oneshot::channel();
    let id = Uuid::new_v4().to_string();
    let events = {
        let mut s = state.lock().ok()?;
        if s.pending.len() >= 6 {
            return None;
        }
        if let reply::Capture::Started(session) = &s.reply {
            if data["session_id"].as_str() != Some(session.as_str()) {
                return None;
            }
        }
        let active = s.turn.as_ref()?;
        if active.key != owner || !active.allow_prompts {
            return None;
        }
        let events = active.events.clone();
        s.pending.insert(
            id.clone(),
            Pending {
                start: Instant::now(),
                tool: data["tool_name"].as_str()?.to_owned(),
                input: data["tool_input"].clone(),
                tx,
            },
        );
        events
    };
    let lease = Lease { id, events, state };
    lease
        .events
        .send(json!({"id":lease.id,"prompt":prompt}))
        .ok()?;
    timeout(TTL, rx).await.ok()?.ok()
}

// Send only bounded, complete tool arguments. Never infer a decision from
// terminal output, tool descriptions, or suggested permanent permission rules.
fn describe(data: &Value, cwd: &str) -> Option<Value> {
    if data["hook_event_name"] != "PermissionRequest"
        || data["cwd"] != cwd
        || !data["agent_id"].is_null()
    {
        return None;
    }
    let input = data["tool_input"].as_object()?;
    let tool = data["tool_name"].as_str()?;
    let raw = data["tool_input"].to_string();
    if raw.len() > 7200 || sensitive(&raw) || sensitive(cwd) {
        return None;
    }
    let clean = |s: &str| {
        !s.chars().any(|c| (c.is_control() && c!='\n') || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200b}'..='\u{200f}'))
    };
    if tool == "AskUserQuestion" {
        let questions = input.get("questions")?.as_array()?;
        if !(1..=4).contains(&questions.len()) {
            return None;
        }
        let mut seen = std::collections::HashSet::new();
        for q in questions {
            let text = q["question"].as_str()?;
            let choices = q["options"].as_array()?;
            if text.trim().is_empty()
                || !clean(text)
                || !seen.insert(text)
                || !(2..=4).contains(&choices.len())
            {
                return None;
            }
            let mut labels = std::collections::HashSet::new();
            for choice in choices {
                let label = choice["label"].as_str()?;
                if label.trim().is_empty()
                    || !clean(label)
                    || !labels.insert(label)
                    || !choice["preview"].is_null()
                    || !clean(choice["description"].as_str().unwrap_or(""))
                {
                    return None;
                }
            }
        }
        return Some(json!({"kind":"question","questions":questions}));
    }
    let field = |k: &str| input.get(k)?.as_str().filter(|s| clean(s));
    let details = match tool {
        "Bash"
            if input.get("dangerouslyDisableSandbox") != Some(&Value::Bool(true))
                && input.get("run_in_background") != Some(&Value::Bool(true)) =>
        {
            field("command")?.to_owned()
        }
        "Read" => field("file_path")?.to_owned(),
        "Write" => format!("{}\n{}", field("file_path")?, field("content")?),
        "Edit" => format!(
            "{}{}\n原文\n{}\n替换为\n{}",
            field("file_path")?,
            if data["tool_input"]["replace_all"] == true {
                "（全部替换）"
            } else {
                ""
            },
            field("old_string")?,
            field("new_string")?
        ),
        _ => return None,
    };
    if details.trim().is_empty() || details.chars().count() > 1600 {
        return None;
    }
    Some(json!({"kind":"permission","tool":tool,"details":details,"cwd":cwd}))
}

pub(super) fn sensitive(s: &str) -> bool {
    static FILTER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
        r"(?i)(password|passphrase|passwd|secret|token|api[_ -]?key|private[ _-]?key|authorization|bearer |credentials?|\.env\b|\.ssh\b|\.aws\b|\.npmrc|\.netrc|\.pem\b|id_rsa|id_ed25519|keychain|\.claude[\\/]|settings(\.local)?\.json|always allow|don't ask again|sk-[a-z0-9_-]{10}|gh[pousr]_|https?://[^/ ]+@|密码|口令|密[钥码]|凭证|验证码|永久授权|始终允许)"
    ).unwrap()
    });
    FILTER.is_match(s)
}

#[cfg(test)]
mod tests;
