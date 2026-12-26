use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

pub struct Gate {
    pub owner: Option<String>,
    pub code: String,
    pub issued: Instant,
    paired_at: i64,
    pub(super) receipts: super::reactions::Receipts,
    seen: HashMap<String, Instant>,
    // The delayed-update token is single-purpose and never goes to WebView.
    updates: HashMap<String, (Instant, String)>,
}
impl Gate {
    pub fn new() -> Self {
        Self {
            owner: None,
            code: uuid::Uuid::new_v4().simple().to_string()[..12].to_owned(),
            issued: Instant::now(),
            paired_at: 0,
            receipts: Default::default(),
            seen: HashMap::new(),
            updates: HashMap::new(),
        }
    }

    pub fn restored(owner: String, now_ms: i64) -> Self {
        Self {
            owner: Some(owner),
            code: String::new(),
            issued: Instant::now(),
            // Delivery retries for pre-restart commands must not execute again.
            paired_at: now_ms,
            receipts: Default::default(),
            seen: HashMap::new(),
            updates: HashMap::new(),
        }
    }

    pub fn take_update(&mut self, id: &str) -> Option<String> {
        self.updates
            .remove(id)
            .filter(|(at, _)| at.elapsed().as_secs() < 60)
            .map(|(_, token)| token)
    }

    pub fn accept(&mut self, app_id: &str, data: &Value, now_ms: i64) -> Option<Value> {
        let header = &data["header"];
        if header["app_id"].as_str()? != app_id {
            return None;
        }
        let event_type = header["event_type"].as_str()?;
        let raw_time = match &header["create_time"] {
            Value::String(s) => s.parse::<i64>().ok()?,
            t => t.as_i64()?,
        };
        // Feishu's card.action.trigger uses microseconds. Message/menu events
        // and some callback deliveries use milliseconds. Compare in ms only.
        let time = if raw_time >= 1_000_000_000_000_000 {
            raw_time / 1_000
        } else {
            raw_time
        };
        if time < self.paired_at || time.abs_diff(now_ms) > 180_000 {
            return None;
        }
        let e = &data["event"];
        let mut id = header["event_id"].as_str()?;
        let (user, mut event) = match event_type {
            "im.message.receive_v1" => {
                let msg = &e["message"];
                if msg["chat_type"] != "p2p" || e["sender"]["sender_type"] != "user" {
                    return None;
                }
                id = msg["message_id"].as_str()?;
                let user = e["sender"]["sender_id"]["open_id"].as_str()?;
                let body = if msg["message_type"] == "text" {
                    let content = serde_json::from_str::<Value>(msg["content"].as_str()?).ok()?;
                    let text = content["text"].as_str()?.trim();
                    if text.is_empty() {
                        return None;
                    }
                    json!({"kind":"text","text":text,"createdAt":time})
                } else {
                    json!({"kind":"unsupported"})
                };
                (user, body)
            }
            "application.bot.menu_v6" => (
                e["operator"]["operator_id"]["open_id"].as_str()?,
                json!({"kind":"menu","text":e["event_key"].as_str()?}),
            ),
            "card.action.trigger" => {
                let raw = &e["action"]["value"];
                let parsed = raw
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok());
                let key = parsed.as_ref().unwrap_or(raw)["sm"].as_str().unwrap_or("");
                let mut click = json!({"kind":"button","text": key});
                if e["action"]["tag"] == "input" {
                    click["input"] = json!(e["action"]["input_value"].as_str().unwrap_or(""));
                    if key.is_empty() {
                        click["text"] = json!(e["action"]["name"].as_str().unwrap_or(""));
                    }
                }
                (e["operator"]["open_id"].as_str()?, click)
            }
            _ => return None,
        };
        if user.is_empty() || id.is_empty() {
            return None;
        }
        match &self.owner {
            Some(owner) if owner != user => return None,
            None => {
                if self.issued.elapsed() >= Duration::from_secs(600)
                    || event["kind"] != "text"
                    || event["text"] != format!("配对 {}", self.code)
                {
                    return None;
                }
                self.paired_at = time;
                self.owner = Some(user.into());
                self.code.clear();
                event = json!({"kind":"paired"});
            }
            _ => {}
        }
        self.seen.retain(|_, t| t.elapsed().as_secs() < 400);
        if self.seen.len() >= 4096 || self.seen.insert(id.into(), Instant::now()).is_some() {
            return None;
        }
        let source = match event["kind"].as_str() {
            Some("text") => Some(id),
            Some("button") if event["input"].is_string() => {
                e["context"]["open_message_id"].as_str()
            }
            _ => None,
        };
        if let Some(receipt) = source.and_then(|message| self.receipts.register(message)) {
            event["receipt"] = json!(receipt);
        }
        if event_type == "card.action.trigger" {
            self.updates
                .retain(|_, (at, _)| at.elapsed().as_secs() < 60);
            if let Some(token) = e["token"]
                .as_str()
                .filter(|t| !t.is_empty() && t.len() <= 4096)
            {
                if self.updates.len() < 64 {
                    self.updates
                        .insert(id.into(), (Instant::now(), token.into()));
                    event["update"] = json!(id);
                }
            }
        }
        Some(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn msg(uid: &str, chat: &str, id: &str, text: &str) -> Value {
        json!({"header":{"app_id":"app","event_id":"ev","create_time":"1000","event_type":"im.message.receive_v1"},"event":{
            "sender":{"sender_type":"user","sender_id":{"open_id":uid}},
            "message":{"message_type":"text","message_id":id,"chat_type":chat,"content":json!({"text":text}).to_string()}
        }})
    }
    #[test]
    fn restored_binding_ignores_previous_commands_and_other_accounts() {
        let mut gate = Gate::restored("a".into(), 1001);
        assert!(gate.code.is_empty());
        let mut command = msg("a", "p2p", "1", "待办 检查");
        assert!(gate.accept("app", &command, 1002).is_none());
        command["header"]["create_time"] = json!("1002");
        assert!(gate.accept("other", &command, 1002).is_none());
        let mut stranger = msg("b", "p2p", "2", "配对 abc");
        stranger["header"]["create_time"] = json!("1002");
        assert!(gate.accept("app", &stranger, 1002).is_none());
        assert_eq!(gate.accept("app", &command, 1002).unwrap()["kind"], "text");
        assert_eq!(gate.owner.as_deref(), Some("a"));
    }

    #[test]
    fn accepts_card_microseconds_after_millisecond_pairing() {
        let mut gate = Gate::new();
        let now_ms = 1_603_977_298_000i64;
        let mut pair = msg("a", "p2p", "1", &format!("配对 {}", gate.code));
        pair["header"]["create_time"] = json!(now_ms.to_string());
        assert!(gate.accept("app", &pair, now_ms).is_some());
        let mut callback = json!({
            "schema":"2.0",
            "header":{"app_id":"app","event_id":"evt","create_time":"1603977298000999","event_type":"card.action.trigger"},
            "event":{"operator":{"open_id":"a"},"action":{"tag":"button","value":{"sm":"control"}}}
        });
        let expected = json!({"kind":"button","text":"control"});
        assert_eq!(
            gate.accept("app", &callback, now_ms + 1),
            Some(expected.clone())
        );
        assert!(gate.accept("app", &callback, now_ms + 1).is_none());

        callback["header"]["event_id"] = json!("evt2");
        callback["header"]["create_time"] = json!((now_ms - 1) * 1000);
        assert!(gate.accept("app", &callback, now_ms).is_none());
        callback["header"]["create_time"] = json!((now_ms + 180_001) * 1000);
        assert!(gate.accept("app", &callback, now_ms).is_none());
        callback["header"]["create_time"] = json!(now_ms * 1000);
        assert!(gate.accept("app", &callback, now_ms + 180_001).is_none());
        assert_eq!(gate.accept("app", &callback, now_ms), Some(expected));
    }
    #[test]
    fn serialized_callback_value_preserves_one_update_without_exposing_token() {
        let mut gate = Gate::restored("a".into(), 1000);
        let mut click = json!({
            "header":{"app_id":"app","event_id":"e","create_time":1200,"event_type":"card.action.trigger"},
            "event":{"operator":{"open_id":"b"},"token":"test-secret","action":{"value":r#"{"sm":"key"}"#}}
        });
        assert!(gate.accept("app", &click, 1201).is_none());
        assert!(gate.take_update("e").is_none());
        click["event"]["operator"]["open_id"] = json!("a");
        let output = gate.accept("app", &click, 1201).unwrap();
        assert_eq!(output, json!({"kind":"button","text":"key","update":"e"}));
        assert_eq!(gate.take_update("e").as_deref(), Some("test-secret"));
        assert!(gate.take_update("e").is_none());
        assert!(gate.accept("app", &click, 1201).is_none());
    }

    #[test]
    fn input_only_for_card_field_and_paired_owner() {
        let mut gate = Gate::restored("a".into(), 1000);
        let mut click = json!({
            "header":{"app_id":"app","event_id":"f","create_time":1200,"event_type":"card.action.trigger"},
            "event":{"operator":{"open_id":"b"},"action":{"tag":"input","name":"field","input_value":"测试"}}
        });
        assert!(gate.accept("app", &click, 1201).is_none());
        click["event"]["operator"]["open_id"] = json!("a");
        assert_eq!(
            gate.accept("app", &click, 1201),
            Some(json!({"kind":"button","text":"field","input":"测试"}))
        );
    }

    #[test]
    fn receipt_requires_verified_inbound_message() {
        let mut gate = Gate::restored("a".into(), 1000);
        assert!(gate
            .accept("app", &msg("b", "p2p", "om_fake", "task"), 1000)
            .is_none());
        assert!(gate
            .accept("app", &msg("a", "group", "om_fake", "task"), 1000)
            .is_none());
        let delivery = gate
            .accept("app", &msg("a", "p2p", "om_ok", "task"), 1000)
            .unwrap();
        assert!(delivery["receipt"].is_string());
        assert!(!delivery.to_string().contains("om_ok"));
    }
    #[test]
    fn expired_pairing_and_menu_identity() {
        let mut gate = Gate::new();
        gate.issued -= Duration::from_secs(601);
        let pair = msg("a", "p2p", "1", &format!("配对 {}", gate.code));
        assert!(gate.accept("app", &pair, 1000).is_none());
        gate.issued = Instant::now();
        assert!(gate.accept("app", &pair, 1000).is_some());
        let mut menu = json!({
            "header":{"app_id":"app","create_time":999,"event_type":"application.bot.menu_v6","event_id":"key"},
            "event":{"event_key":"sm_sessions","operator":{"operator_id":{"open_id":"a"}}}
        });
        assert!(gate.accept("app", &menu, 1000).is_none());
        menu["header"]["create_time"] = json!(1100);
        menu["event"]["operator"]["operator_id"]["open_id"] = json!("b");
        assert!(gate.accept("app", &menu, 1100).is_none());
        menu["event"]["operator"]["operator_id"]["open_id"] = json!("a");
        assert_eq!(
            gate.accept("app", &menu, 1100).unwrap()["text"],
            "sm_sessions"
        );
    }
    #[test]
    fn private_pairing_and_replays() {
        let mut gate = Gate::new();
        let pair = format!("配对 {}", gate.code);
        assert!(gate
            .accept("app", &msg("a", "group", "1", &pair), 1000)
            .is_none());
        assert!(gate
            .accept("app", &msg("a", "p2p", "1", "会话"), 1000)
            .is_none());
        assert!(gate
            .accept("app", &msg("a", "p2p", "1", &pair), 1000)
            .is_some());
        let good = msg("a", "p2p", "2", "待办 123");
        for invalid in [msg("b", "p2p", "2", "会话"), msg("a", "group", "2", "会话")] {
            assert!(gate.accept("app", &invalid, 1000).is_none());
        }
        assert!(gate.accept("another", &good, 1000).is_none());
        assert!(gate.accept("app", &good, 400000).is_none());
        assert!(gate.accept("app", &good, 1000).is_some());
        assert!(gate.accept("app", &good, 1000).is_none());
        let mut button = json!({"header":{"app_id":"app","event_id":"b","create_time":"1000","event_type":"card.action.trigger"},"event":{"operator":{"open_id":"x"},"action":{"value":{"sm":"test"}}}});
        assert!(gate.accept("app", &button, 1000).is_none());
        button["event"]["operator"]["open_id"] = json!("a");
        assert_eq!(gate.accept("app", &button, 1000).unwrap()["text"], "test");
        assert!(gate.accept("app", &button, 1000).is_none());
    }
}
