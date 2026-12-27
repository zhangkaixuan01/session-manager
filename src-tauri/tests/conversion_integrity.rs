use serde_json::{json, Value};
use session_manager::{
    convert::convert,
    model::{
        ConvertArgs,
        Provider::{self, Claude, Codex, Gemini},
    },
    sessions,
    storage::{self, Roots},
};
use std::{
    fs,
    path::{Path, PathBuf},
};

const ID: &str = "00000000-1234-4321-8000-abcdef123456";

struct Fixture {
    _temp: tempfile::TempDir,
    roots: Roots,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let roots = Roots {
            claude: temp.path().join("claude"),
            codex: temp.path().join("codex"),
            gemini: temp.path().join("gemini"),
            sqlite_home: None,
        };
        Self { _temp: temp, roots }
    }

    fn save(&self, from: Provider, records: &[Value]) -> PathBuf {
        let path = match from {
            Claude => self.roots.claude.join(format!("projects/demo/{ID}.jsonl")),
            Codex => self
                .roots
                .codex
                .join(format!("sessions/rollout-demo-{ID}.jsonl")),
            Gemini => self
                .roots
                .gemini
                .join("tmp/demo/chats/session-demo-00000000.jsonl"),
        };
        storage::write_new(&path, records).unwrap();
        path
    }

    fn copy(&self, from: Provider, path: &Path, to: Provider) -> Result<Value, String> {
        let args = ConvertArgs {
            provider_id: from,
            content_revision: None,
            source_path: path.to_string_lossy().into(),
            session_id: ID.into(),
            target_provider: Some(to),
            title: None,
        };
        convert(&self.roots, &args)
    }
}

fn meta() -> Value {
    json!({"type":"session_meta","payload":{"id":ID,"cwd":"/demo"}})
}

fn item(payload: Value) -> Value {
    json!({"type":"response_item","payload":payload})
}

fn message(role: &str, text: &str) -> Value {
    item(json!({"type":"message","role":role,"content":text}))
}

fn rollback(n: usize) -> Value {
    json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":n}})
}

fn body(copy: &Value) -> String {
    fs::read_to_string(copy["newSourcePath"].as_str().unwrap()).unwrap()
}

#[test]
fn conversion_rejects_a_replaced_selection_but_accepts_the_current_snapshot() {
    let f = Fixture::new();
    let path = f.save(Codex, &[meta(), message("user", "selected")]);
    let revision = || sessions::content_revision(&fs::metadata(&path).unwrap());
    let mut args: ConvertArgs = serde_json::from_value(json!({
        "providerId": "codex", "targetProvider": "claude",
        "sourcePath": path, "sessionId": ID, "contentRevision": revision()
    }))
    .unwrap();
    fs::remove_file(&path).unwrap();
    f.save(Codex, &[meta(), message("user", "replacement")]);
    let result = convert(&f.roots, &args).unwrap_err();
    assert!(result.contains("源会话已变化"));
    assert!(!f.roots.claude.exists());
    args.content_revision = Some(revision());
    assert!(body(&convert(&f.roots, &args).unwrap()).contains("replacement"));
    // Live terminal conversions intentionally have no prior list selection.
    assert!(body(&f.copy(Codex, &path, Claude).unwrap()).contains("replacement"));
}

#[test]
fn codex_rollbacks_hide_retracted_turns_and_tools_before_applying_preview_budget() {
    let f = Fixture::new();
    let mut rows = vec![
        meta(),
        message("user", "original"),
        message("assistant", "kept"),
        message("user", "withdrawn first"),
        message("assistant", "withdrawn answer"),
        message("user", "withdrawn second"),
        rollback(1),
        message("user", "withdrawn third"),
        json!({"type":"event_msg","payload":{"type":"user_message","message":"withdrawn third"}}),
        message("user", "<environment_context>hidden</environment_context>"),
        message("user", "<system-reminder>hidden</system-reminder>"),
        item(
            json!({"type":"function_call","call_id":"old","name":"withdrawn_tool","arguments":"{}"}),
        ),
        item(json!({"type":"function_call_output","call_id":"old","output":"withdrawn output"})),
    ];
    rows.extend((0..505).map(|_| message("assistant", "withdrawn stream")));
    rows.extend([rollback(2), message("user", "new question")]);
    let src = f.save(Codex, &rows);
    let before = fs::read(&src).unwrap();
    for full in [false, true] {
        let preview = sessions::dialog(&src, Codex, full).unwrap();
        assert!(!preview.truncated && preview.warning.is_none());
        assert_eq!(preview.session_id.as_deref(), Some(ID));
        assert_eq!(
            preview
                .messages
                .iter()
                .map(|m| m.text.as_str())
                .collect::<Vec<_>>(),
            ["original", "kept", "new question"]
        );
    }
    assert!(sessions::search_contents(&f.roots, "withdrawn").is_empty());
    for to in [Claude, Gemini] {
        let text = body(&f.copy(Codex, &src, to).unwrap());
        assert!(!text.contains("withdrawn"));
        assert!(text.contains("kept") && text.contains("new question"));
    }
    assert_eq!(fs::read(src).unwrap(), before);
}

#[test]
fn unresolved_rollback_or_claude_parent_prevents_complete_exports_and_conversion() {
    let f = Fixture::new();
    let path = f.save(
        Codex,
        &[
            meta(),
            message("user", "sensitive"),
            rollback(2),
            message("user", "after"),
        ],
    );
    let preview = sessions::dialog(&path, Codex, true).unwrap();
    assert!(preview.warning.unwrap().contains("回退"));
    assert_eq!(preview.messages.len(), 1);
    assert_eq!(preview.messages[0].text, "after");
    assert!(f.copy(Codex, &path, Claude).is_err());

    for parent in [None, Some("missing"), Some("b")] {
        let f = Fixture::new();
        let mut second = json!({"type":"assistant","uuid":"b","message":{"content":"second"}});
        if let Some(id) = parent {
            second["parentUuid"] = json!(id);
        }
        let path = f.save(Claude, &[
            json!({"type":"user","uuid":"a","sessionId":ID,"cwd":"/demo","message":{"content":"first"}}),
            second
        ]);
        let preview = sessions::dialog(&path, Claude, true).unwrap();
        let reason = preview.warning.unwrap();
        assert!(reason.contains("第 2 条记录") && reason.contains("父节点"));
        assert!(f.copy(Claude, &path, Gemini).is_err());
        assert!(!f.roots.gemini.exists());
    }
}

#[test]
fn gemini_missing_ids_warn_for_jsonl_delta_and_legacy_json() {
    let f = Fixture::new();
    let header = json!({"sessionId": ID, "directories":["/demo"]});
    let bad = json!({"type":"user","content":"missing id"});
    let good = json!({"id":"ok","type":"gemini","content":"readable"});
    let path = f.save(Gemini, &[header.clone(), bad.clone(), good.clone()]);
    let legacy = path.with_extension("json");
    let mut doc = header.clone();
    doc["messages"] = json!([bad, good]);
    fs::write(&legacy, doc.to_string()).unwrap();
    for p in [&legacy, &path] {
        let preview = sessions::dialog(p, Gemini, true).unwrap();
        assert!(preview.warning.unwrap().contains("消息 ID"));
        assert_eq!(preview.messages.len(), 1);
        assert!(f.copy(Gemini, p, Claude).unwrap_err().contains("消息 ID"));
    }
    let f = Fixture::new();
    let path = f.save(
        Gemini,
        &[
            header,
            json!({"$set":{"messages":[{"type":"user","id":"","content":"empty id"}]}}),
        ],
    );
    assert!(sessions::preview(&path, Gemini).unwrap().warning.is_some());
    assert!(f.copy(Gemini, &path, Codex).is_err());
}

#[test]
fn sanitized_tool_names_do_not_lose_or_swap_parallel_results() {
    let f = Fixture::new();
    let mut rows = vec![meta(), message("user", "question")];
    let calls = [
        ("abc:a", "first"),
        ("abc.a", "second"),
        ("abc_a_2", "third"),
    ];
    for (id, name) in calls {
        rows.push(item(
            json!({"type":"function_call","name":name,"arguments":"{}","call_id":id}),
        ));
    }
    for (id, name) in calls.into_iter().rev() {
        rows.push(item(
            json!({"type":"function_call_output","call_id":id,"output":format!("{name} answered")}),
        ));
    }
    let src = f.save(Codex, &rows);
    for to in [Claude, Gemini] {
        let copy = f.copy(Codex, &src, to).unwrap();
        let lines =
            storage::strict_history(Path::new(copy["newSourcePath"].as_str().unwrap())).unwrap();
        let mut ids = std::collections::HashSet::new();
        let (tools, outputs) = if to == Claude {
            (
                &lines[1]["message"]["content"],
                Some(&lines[2]["message"]["content"]),
            )
        } else {
            (&lines[2]["toolCalls"], None)
        };
        assert_eq!(tools.as_array().unwrap().len(), 3);
        for (i, (_, name)) in calls.iter().enumerate() {
            let tool = &tools[i];
            assert_eq!(tool["name"], *name);
            assert!(ids.insert(tool["id"].as_str().unwrap()));
            if let Some(outputs) = outputs {
                assert_eq!(outputs[i]["tool_use_id"], tool["id"]);
                assert_eq!(outputs[i]["content"], format!("{name} answered"));
            } else {
                let response = &tool["result"][0]["functionResponse"];
                assert_eq!(response["id"], tool["id"]);
                assert_eq!(response["response"]["output"], format!("{name} answered"));
            }
        }
    }
}

#[test]
fn unsuccessful_web_search_is_not_marked_as_a_successful_tool() {
    let f = Fixture::new();
    let mut rows = vec![meta(), message("user", "question")];
    for status in ["failed", "cancelled", "unknown", "incomplete"] {
        rows.push(item(
            json!({"type":"web_search_call","status":status,"action":{"query":"rust"}}),
        ));
    }
    let path = f.save(Codex, &rows);
    for to in [Claude, Gemini] {
        let text = body(&f.copy(Codex, &path, to).unwrap());
        assert!(!text.contains("搜索已完成"));
        for expected in ["搜索失败", "搜索已取消", "搜索结果未知", "搜索未完成"]
        {
            assert!(text.contains(expected));
        }
        let flag = if to == Claude {
            r#""is_error":true"#
        } else {
            r#""status":"error""#
        };
        assert_eq!(text.matches(flag).count(), 4);
    }
}

#[test]
fn image_tool_results_omit_payload_and_keep_neighboring_text() {
    let f = Fixture::new();
    let media = json!({"type":"image","source":{"type":"base64","data":"sensitiveImageData"}});
    let path = f.save(Claude, &[
        json!({"type":"user","sessionId":ID,"cwd":"/demo","message":{"content":"question"}}),
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"a:b","name":"Read"},{"type":"tool_use","id":"a.b","name":"Read"}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a:b","content":[media]},{"type":"tool_result","tool_use_id":"a.b","content":[media,{"type":"text","text":"retained"}]}]}})
    ]);
    for to in [Codex, Gemini] {
        let copy = f.copy(Claude, &path, to).unwrap();
        let text = body(&copy);
        assert!(copy["warnings"].to_string().contains("略过 2 个"));
        assert!(!text.contains("sensitiveImageData"));
        assert!(text.contains("retained"));
        assert_eq!(text.matches("非文本工具结果").count(), 2);
    }
}

#[test]
fn gemini_validation_and_registration_failures_leave_no_new_project() {
    let f = Fixture::new();
    let chunk = |ch: &str| json!({"type":"assistant","message":{"id":"shared","content":ch.repeat(4*1024*1024)}});
    let path = f.save(
        Claude,
        &[
            json!({"type":"user","sessionId":ID,"cwd":"/demo","message":{"content":"question"}}),
            chunk("a"),
            chunk("b"),
        ],
    );
    assert!(f.copy(Claude, &path, Gemini).unwrap_err().contains("8 MiB"));
    assert!(!f.roots.gemini.join("projects.json").exists());
    assert!(!f.roots.gemini.join("tmp/demo").exists());

    let path = f.save(Codex, &[meta(), message("user", "valid")]);
    let registry = f.roots.gemini.join("projects.json");
    let old = r#"{"projects":{"/prior":"prior"},"extra":1}"#;
    fs::write(&registry, old).unwrap();
    let perms = fs::metadata(&registry).unwrap().permissions();
    let mut locked = perms.clone();
    locked.set_readonly(true);
    fs::set_permissions(&registry, locked).unwrap();
    let result = f.copy(Codex, &path, Gemini);
    fs::set_permissions(&registry, perms).unwrap();
    assert!(result.unwrap_err().contains("只读"));
    assert_eq!(fs::read_to_string(registry).unwrap(), old);
    assert!(!f.roots.gemini.join("tmp/demo").exists());
}

#[test]
fn gemini_attachment_patches_and_codex_mixed_outputs_keep_text_without_embedded_media() {
    for (from, rows) in [
        (
            Gemini,
            vec![
                json!({"sessionId":ID, "directories":["/demo"]}),
                json!({"id":"u","type":"user","content":"question"}),
                json!({"id":"m","type":"gemini","toolCalls":[{"name":"inspect","id":"call","status":"executing"}]}),
                json!({"$patch":{"id":"m","toolCalls":[{"id":"call","status":"success","result":[
                    {"functionResponse":{"response":{"output":"retained"},"parts":[{"inlineData":{"mimeType":"image/png","data":"sensitiveImageData"}}]}}
                ]}]}}),
            ],
        ),
        (
            Codex,
            vec![
                meta(),
                message("user", "question"),
                item(
                    json!({"type":"function_call","name":"inspect","arguments":"{}","call_id":"call"}),
                ),
                item(
                    json!({"type":"function_call_output","call_id":"call","output":[
                        {"type":"input_image","image_url":"sensitiveImageData"},{"type":"input_text","text":"retained"}
                    ]}),
                ),
            ],
        ),
    ] {
        let f = Fixture::new();
        let file = f.save(from, &rows);
        let copy = f.copy(from, &file, Claude).unwrap();
        let text = body(&copy);
        assert!(!text.contains("sensitiveImageData"));
        assert!(text.contains("retained"));
        assert!(text.contains("非文本工具结果"));
        assert!(copy["warnings"].to_string().contains("略过 1 个"));
    }
}
