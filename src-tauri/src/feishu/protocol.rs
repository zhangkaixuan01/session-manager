//! Feishu persistent connection frame (pbbp2). Only v2 event delivery is supported.
use base64::{engine::general_purpose::STANDARD, Engine};
use prost::Message;
use serde_json::{json, Value};
use std::{collections::HashMap, time::Instant};

#[derive(Clone, Message)]
pub struct Header {
    #[prost(string, required, tag = "1")]
    key: String,
    #[prost(string, required, tag = "2")]
    value: String,
}

#[derive(Clone, Message)]
pub struct Frame {
    #[prost(uint64, required, tag = "1")]
    seq: u64,
    #[prost(uint64, required, tag = "2")]
    log: u64,
    #[prost(int32, required, tag = "3")]
    service: i32,
    #[prost(int32, required, tag = "4")]
    pub method: i32,
    #[prost(message, repeated, tag = "5")]
    headers: Vec<Header>,
    #[prost(string, optional, tag = "6")]
    encoding: Option<String>,
    #[prost(string, optional, tag = "7")]
    content_type: Option<String>,
    #[prost(bytes = "vec", tag = "8")]
    payload: Vec<u8>,
    #[prost(string, optional, tag = "9")]
    log_id: Option<String>,
}

impl Frame {
    fn field(&self, key: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|h| h.key == key)
            .map(|h| h.value.as_str())
    }
    pub fn ping(service: i32) -> Self {
        Self {
            service,
            headers: vec![Header {
                key: "type".into(),
                value: "ping".into(),
            }],
            ..Self::default()
        }
    }
    pub fn ack(mut self, callback: bool, accepted: bool) -> Self {
        let mut data = json!({"code":200});
        if callback {
            let toast = if accepted {
                json!({"type":"info","content":"已收到，正在处理…"})
            } else {
                json!({"type":"warning","content":"操作未重复执行。请检查配对或发送「会话」刷新。"})
            };
            data["data"] = json!(STANDARD.encode(json!({"toast":toast}).to_string()));
        }
        self.payload = data.to_string().into_bytes();
        self.headers.push(Header {
            key: "biz_rt".into(),
            value: "0".into(),
        });
        self
    }
}

struct Parts {
    started: Instant,
    bytes: usize,
    parts: Vec<Option<Vec<u8>>>,
}
#[derive(Default)]
pub struct Assembler(HashMap<String, Parts>);

impl Assembler {
    pub fn event(&mut self, frame: &Frame) -> Option<Value> {
        if frame.method != 1 || frame.field("type") != Some("event") {
            return None;
        }
        let count = frame.field("sum").unwrap_or("1").parse::<usize>().ok()?;
        let seq = frame.field("seq").unwrap_or("0").parse::<usize>().ok()?;
        if count > 64 || seq >= count || frame.payload.len() > 262_144 {
            return None;
        }
        if count == 1 {
            return serde_json::from_slice(&frame.payload).ok();
        }
        let id = frame.field("message_id")?;
        self.0.retain(|_, p| p.started.elapsed().as_secs() < 15);
        if self.0.len() >= 16 && !self.0.contains_key(id) {
            return None;
        }
        let parts = self.0.entry(id.into()).or_insert_with(|| Parts {
            started: Instant::now(),
            bytes: 0,
            parts: vec![None; count],
        });
        if count != parts.parts.len() || parts.parts[seq].is_some() {
            return None;
        }
        parts.bytes += frame.payload.len();
        if parts.bytes > 262_144 {
            self.0.remove(id);
            return None;
        }
        parts.parts[seq] = Some(frame.payload.clone());
        if parts.parts.iter().any(Option::is_none) {
            return None;
        }
        let bytes: Vec<u8> = self
            .0
            .remove(id)?
            .parts
            .into_iter()
            .flatten()
            .flatten()
            .collect();
        serde_json::from_slice(&bytes).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reordered_fragments_and_ack() {
        let mut decoder = Assembler::default();
        let mut part = Frame {
            method: 1,
            headers: [
                ("type", "event"),
                ("sum", "2"),
                ("message_id", "a"),
                ("seq", "1"),
            ]
            .map(|(k, v)| Header {
                key: k.into(),
                value: v.into(),
            })
            .into(),
            payload: b"true}".to_vec(),
            ..Default::default()
        };
        assert!(decoder.event(&part).is_none());
        assert!(decoder.event(&part).is_none());
        part.headers[3].value = "0".into();
        part.payload = b"{\"ok\":".to_vec();
        assert_eq!(decoder.event(&part), Some(json!({"ok":true})));
        let ack = Frame::decode(part.clone().ack(true, true).encode_to_vec().as_slice()).unwrap();
        assert_eq!(ack.field("biz_rt"), Some("0"));
        for (accepted, kind) in [(true, "info"), (false, "warning")] {
            let response: Value =
                serde_json::from_slice(&part.clone().ack(true, accepted).payload).unwrap();
            let body = STANDARD.decode(response["data"].as_str().unwrap()).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap()["toast"]["type"],
                kind
            );
        }
        let ordinary: Value = serde_json::from_slice(&part.ack(false, true).payload).unwrap();
        assert_eq!(ordinary, json!({"code":200}));
        assert_eq!(
            serde_json::from_slice::<Value>(&ack.payload).unwrap()["code"],
            200
        );
    }
}
