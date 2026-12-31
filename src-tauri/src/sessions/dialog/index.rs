//! An appendable projection of conversation records. Keep only display text,
//! links and turn boundaries. Tool payloads and media die with each row.
use super::super::visibility::{ClaudeLineage, CodexTimeline};
use super::super::{candidate, is_codex_tool_item, text, REMINDER_RE};
use crate::gemini;
use crate::model::{PreviewMessage, Provider, Result};
use crate::storage;
use serde_json::Value;
use std::sync::Arc;

type Message = Arc<PreviewMessage>;
struct Event {
    index: usize,
    identified: bool,
    message_id: Option<String>,
    progress: bool,
    message: Option<Message>,
}

#[derive(Default)]
pub(in crate::sessions) struct Index {
    pub(super) parts: Vec<super::page::Part>,
    pub revision: String,
    pub checkpoint: Option<storage::Checkpoint>,
    pub id: Option<String>,
    pub warning: Option<String>,
    pub subagent: bool,
    pub visible: Vec<Message>,
    pub latest: Vec<Message>,
    pub gemini: Option<Box<gemini::Accumulator>>,
    pub active: Option<i64>,
    // The recovered prefix is for reading only, never remote turn evidence.
    recovered_end: usize,
    pub(super) recovered: bool,
    records: usize,
    events: Vec<Event>,
    claude: ClaudeLineage,
    codex: CodexTimeline,
    bytes: usize,
}

fn body(text: Option<String>, images: usize) -> Option<String> {
    if images == 0 {
        return text;
    }
    let mut out = if images == 1 {
        "[图片附件]".into()
    } else {
        format!("[{images} 张图片附件]")
    };
    if let Some(text) = text {
        out.push('\n');
        out.push_str(&text);
    }
    Some(out)
}

fn progress(provider: Provider, p: &Value) -> bool {
    p["phase"] == "commentary"
        || matches!(p["stop_reason"].as_str(), Some("tool_use" | "pause_turn"))
        || (provider == Provider::Claude
            && p["stop_reason"].is_null()
            && p["content"].as_array().is_some_and(|blocks| {
                blocks
                    .iter()
                    .any(|b| matches!(b["type"].as_str(), Some("tool_use" | "server_tool_use")))
            }))
}

impl Index {
    pub fn weight(&self) -> usize {
        self.bytes
            + self.claude.weight
            + self.events.capacity() * 112
            + self.gemini.as_ref().map_or(0, |g| g.weight)
            + 1024
    }
    pub fn push(&mut self, provider: Provider, row: &Value) -> Result<()> {
        if let Some(gemini) = &mut self.gemini {
            return gemini.observe(row);
        }
        // A rollout can start after compaction. Give each retained item its
        // own timeline position so later rollbacks remove the right turns.
        // A previous real or rolled-back conversation must never be replayed.
        if provider == Provider::Codex
            && row["type"] == "compacted"
            && self.codex.warning.is_none()
            && !self.events.iter().any(|e| e.message.is_some())
        {
            if let Some(history) = row["payload"]["replacement_history"].as_array() {
                for item in history {
                    if item["type"] != "message" {
                        continue;
                    }
                    self.push(
                        provider,
                        &serde_json::json!({"type":"response_item","payload":item}),
                    )?;
                }
                if self.events.iter().any(|e| e.message.is_some()) {
                    self.recovered_end = self.records;
                }
            }
        }
        let index = self.records;
        self.records += 1;
        if self.id.is_none() {
            self.id = if provider == Provider::Claude {
                row["sessionId"].as_str()
            } else if row["type"] == "session_meta" {
                row["payload"]["id"]
                    .as_str()
                    .or_else(|| row["payload"]["session_id"].as_str())
            } else {
                None
            }
            .map(str::to_owned);
        }
        if provider == Provider::Claude {
            self.claude.history(row);
        } else {
            if row["type"] == "session_meta" && row["payload"]["source"].get("subagent").is_some() {
                self.subagent = true;
            }
            self.codex.observe(index, row);
        }
        if let Some(event) = event(provider, row, index) {
            self.bytes += event.message_id.as_ref().map_or(0, String::len)
                + event.message.as_ref().map_or(0, |m| 96 + m.text.len());
            self.events.push(event);
        }
        if self.weight() > 128 * 1024 * 1024 {
            return Err("会话索引超过内存安全上限，无法核实最新消息".into());
        }
        Ok(())
    }

    pub fn finish(&mut self, check: &dyn Fn() -> Result<()>) -> Result<()> {
        let mut view = View::default();
        if let Some(g) = &self.gemini {
            self.warning = self.warning.take().or_else(|| g.incomplete.clone());
            self.subagent = g.kind.as_deref() == Some("subagent");
            self.active = g.last_updated;
            if !self.subagent && g.messages.iter().any(gemini::is_visible_user_or_gemini_msg) {
                self.id.clone_from(&g.session_id);
                for msg in &g.messages {
                    check()?;
                    if !gemini::is_visible_user_or_gemini_msg(msg) {
                        continue;
                    }
                    let user = msg.role == "user";
                    let clean = msg.text.trim();
                    let message = body(
                        (!clean.is_empty()).then(|| clean.to_owned()),
                        if user { msg.image_count } else { 0 },
                    )
                    .map(|text| {
                        Arc::new(PreviewMessage {
                            role: if user { "user" } else { "assistant" }.into(),
                            ts: msg.timestamp,
                            text,
                        })
                    });
                    view.add(&Event {
                        message,
                        progress: !user && msg.has_tools,
                        identified: false,
                        index: 0,
                        message_id: None,
                    });
                }
            } else {
                self.id = None;
            }
        } else {
            let active = self.claude.finish();
            self.recovered = false;
            for e in &self.events {
                check()?;
                if active.contains(e.index, e.identified) && self.codex.contains(e.index) {
                    view.add(e);
                    if e.index < self.recovered_end {
                        self.recovered |= e.message.is_some();
                        view.latest.clear();
                        view.latest_previous = None;
                    }
                }
            }
            self.warning = self
                .warning
                .take()
                .or(active.warning)
                .or_else(|| self.codex.warning.clone());
        }
        self.visible = view.visible;
        self.latest = view.latest;
        self.prepare_pages();
        Ok(())
    }
}

pub(in crate::sessions) fn display_message(provider: Provider, row: &Value) -> Option<Message> {
    event(provider, row, 0)?.message
}

fn event(provider: Provider, v: &Value, index: usize) -> Option<Event> {
    let mut e = Event {
        index,
        identified: false,
        progress: false,
        message: None,
        message_id: None,
    };
    let (p, role) = if provider == Provider::Claude {
        if v["isMeta"] == true || v["isSidechain"] == true || v["isCompactSummary"] == true {
            return None;
        }
        e.identified = v["uuid"].as_str().is_some_and(|id| !id.is_empty());
        (&v["message"], v["type"].as_str()?)
    } else {
        if v["type"] != "response_item" {
            return None;
        }
        let p = &v["payload"];
        if p["type"] != "message" {
            e.progress = is_codex_tool_item(p["type"].as_str()?);
            return e.progress.then_some(e);
        }
        (p, p["role"].as_str()?)
    };
    if !matches!(role, "user" | "assistant") {
        return None;
    }
    e.progress = role == "assistant" && progress(provider, p);
    let images = if role == "user" {
        p["content"].as_array().map_or(0, |a| {
            a.iter()
                .filter(|b| matches!(b["type"].as_str(), Some("image" | "input_image")))
                .count()
        })
    } else {
        0
    };
    let plain = text(&p["content"]);
    // Workspace instructions and IDE envelopes are injected into user rows.
    // An assistant may legitimately produce a document with the same heading.
    let visible = if role == "assistant" && provider == Provider::Codex {
        let s = plain.trim();
        (!s.is_empty()).then(|| s.to_owned())
    } else {
        candidate(provider, &REMINDER_RE.replace_all(&plain, ""))
    };
    if let Some(text) = body(visible, images) {
        if provider == Provider::Claude && role == "assistant" {
            e.message_id = p["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        e.message = Some(Arc::new(PreviewMessage {
            role: role.to_owned(),
            text,
            ts: storage::timestamp(&v["timestamp"]),
        }));
    }
    (e.message.is_some() || e.progress).then_some(e)
}

#[derive(Default)]
struct View {
    visible: Vec<Message>,
    latest: Vec<Message>,
    previous: Option<String>,
    latest_previous: Option<String>,
}

fn merge(out: &mut Vec<Message>, m: &Message, same: bool) {
    if let Some(last) = out
        .last_mut()
        .filter(|last| same && last.role == "assistant")
    {
        let current = &mut Arc::make_mut(last).text;
        if m.text.starts_with(current.as_str()) {
            current.clone_from(&m.text);
        } else if !current.ends_with(m.text.as_str()) {
            current.push('\n');
            current.push_str(&m.text);
        }
    } else {
        out.push(m.clone());
    }
}

impl View {
    fn add(&mut self, e: &Event) {
        if e.progress {
            if self.latest.last().is_some_and(|m| m.role == "assistant") {
                self.latest.pop();
            }
            self.latest_previous = None;
        }
        let Some(m) = &e.message else {
            return;
        };
        let same = |id: &Option<String>| id.is_some() && id == &e.message_id;
        merge(&mut self.visible, m, same(&self.previous));
        self.previous.clone_from(&e.message_id);
        if e.progress {
            return;
        }
        let continuation = same(&self.latest_previous);
        if m.role == "user" {
            self.latest.clear();
        } else if !continuation && self.latest.last().is_some_and(|m| m.role == "assistant") {
            self.latest.pop();
        }
        merge(&mut self.latest, m, continuation);
        self.latest_previous.clone_from(&e.message_id);
    }
}
