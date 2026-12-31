use super::*;
use crate::storage;
use serde_json::{json, Value};

const ID: &str = "99999999-1111-4111-8111-999999999999";
const TS: &str = "2026-01-03T10:00:00Z";

fn entry(provider: Provider, id: usize, role: &str, text: &str) -> Value {
    match provider {
        Provider::Claude => json!({"sessionId":ID,"type":role,"timestamp":TS,
            "message":{"id":id.to_string(),"content":text}}),
        Provider::Codex => json!({"type":"response_item","timestamp":TS,
            "payload":{"type":"message","role":role,"content":[{"type":if role=="user" {"input_text"} else {"output_text"},"text":text}]}}),
        Provider::Gemini => {
            json!({"id":id.to_string(),"type":if role=="user" {"user"} else {"gemini"},"timestamp":TS,"content":text})
        }
    }
}

#[test]
fn latest_turn_survives_preview_eviction_and_never_borrows_an_older_answer() {
    for provider in [Provider::Claude, Provider::Codex, Provider::Gemini] {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("session-2026-01-03T10-00-99999999.jsonl");
        let mut rows = vec![match provider {
            Provider::Claude => json!({"sessionId":ID,"type":"summary"}),
            Provider::Codex => json!({"type":"session_meta","payload":{"id":ID}}),
            Provider::Gemini => json!({"sessionId":ID,"projectHash":"abc","startTime":TS}),
        }];
        rows.push(entry(provider, 1, "user", "first"));
        rows.push(entry(provider, 2, "assistant", "stale"));
        rows.push(entry(provider, 3, "user", "second"));
        rows.extend((4..510).map(|id| entry(provider, id, "assistant", "intermediate")));
        rows.push(entry(provider, 510, "assistant", "last"));
        storage::write_new(&file, &rows).unwrap();
        let ui = preview(&file, provider).unwrap();
        assert!(ui.truncated);
        assert!(!ui.messages.iter().any(|m| m.role == "user"));
        let result = latest_turn(&file, provider).unwrap();
        assert!(result.warning.is_none(), "{:?}", result.warning);
        assert_eq!(result.session_id.as_deref(), Some(ID));
        assert_eq!(result.messages.len(), 2);
        assert_eq!(result.messages[0].text, "second");
        assert!(result.messages[0].ts.is_some());
        assert_eq!(result.messages[1].text, "last");

        rows.push(entry(provider, 511, "user", "third"));
        let next = dir.path().join("session-2026-01-03T10-01-99999999.jsonl");
        storage::write_new(&next, &rows).unwrap();
        let result = latest_turn(&next, provider).unwrap();
        assert_eq!(result.messages.len(), 1);
        assert_eq!(result.messages[0].text, "third");
    }
}

#[test]
fn tool_progress_is_not_a_reply_and_long_final_answers_keep_both_ends() {
    for provider in [Provider::Claude, Provider::Codex, Provider::Gemini] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-2026-01-03T10-00-99999999.jsonl");
        let mut progress = entry(provider, 2, "assistant", "tool progress");
        match provider {
            Provider::Claude => progress["message"]["stop_reason"] = json!("tool_use"),
            Provider::Codex => progress["payload"]["phase"] = json!("commentary"),
            Provider::Gemini => {
                progress["toolCalls"] =
                    json!([{"id":"tool","name":"read_file","args":{},"status":"success"}])
            }
        }
        let mut rows = vec![
            json!({"sessionId":ID,"projectHash":"abc","startTime":TS}),
            entry(provider, 1, "user", "task"),
            progress,
        ];
        storage::write_new(&path, &rows).unwrap();
        assert_eq!(latest_turn(&path, provider).unwrap().messages.len(), 1);
        rows.push(entry(
            provider,
            3,
            "assistant",
            &format!("start{}end", "好".repeat(30_000)),
        ));
        let next = dir.path().join("session-2026-01-03T10-01-99999999.jsonl");
        storage::write_new(&next, &rows).unwrap();
        let result = latest_turn(&next, provider).unwrap();
        assert!(result.truncated);
        let text = &result.messages[1].text;
        assert!(text.len() <= REPLY_BYTES && text.starts_with("start") && text.ends_with("end"));
    }
}

#[test]
fn latest_turn_invalidates_unmarked_progress_when_a_tool_starts() {
    for provider in [Provider::Claude, Provider::Codex] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        let tool = if provider == Provider::Claude {
            json!({"type":"assistant","sessionId":ID,"message":{"id":"2","stop_reason":null,
                "content":[{"type":"tool_use","id":"call","name":"Read","input":{}}]}})
        } else {
            json!({"type":"response_item","payload":{"type":"function_call","name":"read","call_id":"call"}})
        };
        let rows = [
            entry(provider, 1, "user", "task"),
            entry(provider, 2, "assistant", "still working"),
            tool,
        ];
        storage::write_new(&path, &rows).unwrap();
        assert_eq!(preview(&path, provider).unwrap().messages.len(), 2);
        let pending = latest_turn(&path, provider).unwrap();
        assert_eq!(pending.messages.len(), 1, "{provider:?}");
        storage::append(&path, &entry(provider, 3, "assistant", "complete")).unwrap();
        let done = latest_turn(&path, provider).unwrap();
        assert_eq!(done.messages.len(), 2);
        assert_eq!(done.messages[1].text, "complete");
    }
}
