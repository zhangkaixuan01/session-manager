use super::State;
use crate::remote_reply::{bounded_reply, REPLY_BYTES};
use serde_json::{json, Value};
use std::sync::Mutex;

// A Stop alone is not evidence of whose question was answered. Require the
// exact expanded paste on this pane, then the same main session at Stop.
#[derive(Default)]
pub(super) enum Capture {
    #[default]
    Off,
    Pasted(String),
    Armed(String),
    Started(String),
}

fn normalize(text: &str) -> String {
    text.trim().replace("\r\n", "\n").replace('\r', "\n")
}

impl Capture {
    pub(super) fn paste(text: &str) -> Self {
        Self::Pasted(normalize(text))
    }

    pub(super) fn arm(&mut self, enabled: bool) {
        *self = match std::mem::take(self) {
            Self::Pasted(text) if enabled => Self::Armed(text),
            _ => Self::Off,
        };
    }

    fn update(&mut self, data: &Value, preview: bool) -> Option<Value> {
        let session = data["session_id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)?;
        match data["hook_event_name"].as_str()? {
            "UserPromptSubmit" => {
                let previous = std::mem::take(self);
                if let Self::Armed(expected) = previous {
                    if data["prompt"]
                        .as_str()
                        .is_some_and(|text| normalize(text) == expected)
                    {
                        *self = Self::Started(session.to_owned());
                        return Some(json!({"phase":"started","sessionId":session}));
                    }
                }
                // Never accept a completion after an intervening user turn.
                Some(json!({"phase":"discarded"}))
            }
            name @ ("Stop" | "StopFailure") => {
                if !matches!(self, Self::Started(id) if id == session) {
                    return None;
                }
                *self = Self::Off;
                let failed = name == "StopFailure";
                let mut event =
                    json!({"phase":if failed {"failed"} else {"finished"},"sessionId":session});
                if preview && !failed {
                    if let Some(text) = data["last_assistant_message"].as_str() {
                        event["body"] = json!(bounded_reply(text, REPLY_BYTES));
                        if text.len() > REPLY_BYTES {
                            event["truncated"] = json!(true);
                        }
                    }
                }
                Some(event)
            }
            _ => None,
        }
    }
}

pub(super) fn observe(state: &Mutex<State>, owner: &str, data: &Value, cwd: &str) {
    if data["cwd"] != cwd || !data["agent_id"].is_null() {
        return;
    }
    let Ok(mut state) = state.lock() else { return };
    let Some(active) = state.turn.as_ref().filter(|t| t.key == owner) else {
        return;
    };
    let events = active.events.clone();
    let preview = active.preview;
    let Some(event) = state.reply.update(data, preview) else {
        return;
    };
    // Revoke the turn and its permission requests together, before a new
    // local prompt can reach the same pane or an old card can be answered.
    if matches!(state.reply, Capture::Off) {
        state.pending.clear();
        state.turn = None;
    }
    drop(state);
    let _ = events.send(json!({"claudeTurn":event}));
}
