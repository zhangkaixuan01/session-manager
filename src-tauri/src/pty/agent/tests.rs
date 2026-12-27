use super::*;
use serde_json::{json, Value};
use std::sync::mpsc::{channel, Receiver};
use tauri::ipc::InvokeResponseBody;

struct Test {
    session: Session,
    cli: Receiver<Value>,
    ui: Receiver<Value>,
    sid: String,
}
fn events<T: serde::Serialize>() -> (Channel<T>, Receiver<Value>) {
    let (tx, rx) = channel();
    let chan = Channel::new(move |e| {
        if let InvokeResponseBody::Json(raw) = e {
            let _ = tx.send(serde_json::from_str(&raw).unwrap());
        }
        Ok(())
    });
    (chan, rx)
}
fn remote(preview: bool) -> (Turn, Receiver<Value>) {
    let (events, rx) = events();
    (
        Turn {
            preview,
            allow_prompts: preview,
            link: "bot".into(),
            key: "turn".into(),
            events,
        },
        rx,
    )
}
impl Test {
    fn open(provider: Provider) -> Self {
        Self::open_with_caps(provider, json!({}))
    }
    fn open_with_caps(provider: Provider, caps: Value) -> Self {
        let (tx, cli) = mpsc::sync_channel(32);
        let (ui, rx) = events();
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let sid = Uuid::new_v4().to_string();
        let mut s = Session::new(provider, cwd.clone(), None, false, tx, ui).unwrap();
        assert_eq!(cli.try_recv().unwrap()["method"], "initialize");
        s.read(json!({"id":1,"result":{"agentCapabilities":caps}}))
            .unwrap();
        if provider == Provider::Codex {
            assert_eq!(cli.try_recv().unwrap()["method"], "initialized");
            assert_eq!(cli.try_recv().unwrap()["method"], "thread/start");
            s.read(json!({"id":2,"result":{"cwd":cwd,"thread":{"id":sid}}}))
                .unwrap();
        } else {
            assert_eq!(cli.try_recv().unwrap()["method"], "session/new");
            s.read(json!({"id":2,"result":{"sessionId":sid}})).unwrap();
        }
        assert_eq!(rx.try_recv().unwrap()["event"]["kind"], "ready");
        Self {
            session: s,
            cli,
            ui: rx,
            sid,
        }
    }
    fn start(&mut self, preview: bool) -> Receiver<Value> {
        self.start_with_grants(preview, preview)
    }
    fn start_with_grants(&mut self, preview: bool, allow_prompts: bool) -> Receiver<Value> {
        let (mut t, rx) = remote(preview);
        t.allow_prompts = allow_prompts;
        self.session.submit("hello", None, Some(t)).unwrap();
        assert!(self.session.submit("second", None, None).is_err());
        assert_eq!(self.ui.try_recv().unwrap()["event"]["kind"], "start");
        let v = self.cli.try_recv().unwrap();
        if v["method"] == "turn/start" {
            self.session
                .read(json!({"id":v["id"],"result":{"turn":{"id":"T"}}}))
                .unwrap();
        }
        rx
    }
    fn cmd(&mut self) {
        self.session.read(json!({"method":"item/commandExecution/requestApproval","id":27,"params":{"threadId":self.sid,"turnId":"T","command":"echo test","cwd":std::env::temp_dir()}})).unwrap()
    }
    fn finish(&mut self) {
        self.session.read(json!({"method":"turn/completed","params":{"threadId":self.sid,"turn":{"id":"T","status":"completed"}}})).unwrap()
    }
}

#[test]
fn codex_only_the_current_final_answer_is_forwarded() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    for (sid, turn, phase, text) in [
        (&t.sid, "T", "final_answer", "ok"),
        (&t.sid, "T", "commentary", "private"),
        (&t.sid, "other", "final_answer", "old"),
        (&"other".to_string(), "T", "final_answer", "foreign"),
    ] {
        t.session.read(json!({"method":"item/completed","params":{"threadId":sid,"turnId":turn,"item":{"type":"agentMessage","phase":phase,"text":text}}})).unwrap();
    }
    t.finish();
    assert_eq!(
        rx.try_recv().unwrap()["result"],
        json!({"body":"ok","failed":false})
    );
}

#[test]
fn approval_is_per_request_and_rejects_replays_and_other_links() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    t.cmd();
    let e = rx.try_recv().unwrap();
    assert_eq!(e["prompt"]["details"], "echo test");
    let answer = || Control::Answer {
        turn: "turn".into(),
        id: e["id"].as_str().unwrap().to_string(),
        decision: claude_hook::Decision::Allow {},
    };
    assert!(t.session.control(Some("wrong"), answer()).is_err());
    t.session.control(Some("bot"), answer()).unwrap();
    assert!(t.session.control(Some("bot"), answer()).is_err());
    let reply = t.cli.try_recv().unwrap();
    assert_eq!(reply["id"], 27);
    assert_eq!(reply["result"], json!({"decision":"accept"}));
}

#[test]
fn codex_questions_use_real_ids_and_respect_secret_fields() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    for secret in [true, false] {
        t.session.read(json!({"method":"item/tool/requestUserInput","id":if secret {22}else{23},"params":{"threadId":t.sid,"turnId":"T","questions":[{"id":"a","isSecret":secret,"isOther":true,"question":"Which?","options":[{"label":"red"},{"label":"blue"}]}]}})).unwrap();
    }
    assert_eq!(t.cli.try_recv().unwrap()["result"], json!({"answers":{}}));
    let req = rx.try_recv().unwrap();
    t.session
        .control(
            Some("bot"),
            Control::Answer {
                turn: "turn".into(),
                id: req["id"].as_str().unwrap().to_owned(),
                decision: claude_hook::Decision::Answers {
                    values: vec!["green".into()],
                },
            },
        )
        .unwrap();
    assert_eq!(
        t.cli.try_recv().unwrap()["result"],
        json!({"answers":{"a":{"answers":["green"]}}})
    );
}
#[test]
fn prompt_and_reply_grants_do_not_imply_each_other() {
    for prompts in [true, false] {
        let mut t = Test::open(Provider::Codex);
        let rx = t.start_with_grants(!prompts, prompts);
        t.cmd();
        let prompt = t.ui.try_recv().unwrap();
        assert_eq!(prompt["event"]["kind"], "prompt");
        assert_eq!(rx.try_recv().is_ok(), prompts);
        let action = Control::Answer {
            turn: "turn".into(),
            id: prompt["event"]["id"].as_str().unwrap().into(),
            decision: claude_hook::Decision::Allow {},
        };
        assert_eq!(t.session.control(Some("bot"), action).is_ok(), prompts);
        if prompts {
            assert!(rx.try_recv().unwrap()["id"].is_string());
        }
        t.session.read(json!({"method":"item/completed","params":{"threadId":t.sid,"turnId":"T","item":{"type":"agentMessage","text":"response"}}})).unwrap();
        t.finish();
        assert_eq!(
            rx.try_recv().unwrap()["result"]["body"],
            if prompts { "" } else { "response" }
        );
    }
}
#[test]
fn disabled_preview_sends_status_and_keeps_confirmation_local() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(false);
    t.cmd();
    assert_eq!(t.ui.try_recv().unwrap()["event"]["kind"], "prompt");
    assert!(rx.try_recv().is_err());
    t.session.read(json!({"method":"item/completed","params":{"threadId":t.sid,"turnId":"T","item":{"type":"agentMessage","text":"private result"}}})).unwrap();
    t.finish();
    assert_eq!(rx.try_recv().unwrap()["result"]["body"], "");
}
#[test]
fn gemini_ignores_replay_and_thoughts_and_allows_only_once() {
    let mut t = Test::open(Provider::Gemini);
    let update = |sid: &str, kind: &str, text: &str| json!({"method":"session/update","params":{"sessionId":sid,"update":{"sessionUpdate":kind,"content":{"type":"text","text":text}}}});
    t.session
        .read(update(&t.sid, "agent_message_chunk", "old"))
        .unwrap();
    let rx = t.start(true);
    let mut req = json!({"method":"session/request_permission","id":42,"params":{"sessionId":t.sid,"toolCall":{"kind":"edit","content":[{"type":"diff","path":"a","oldText":"b","newText":"c"}]},"options":[{"optionId":"proceed_always","kind":"allow_always"},{"optionId":"proceed_once","kind":"allow_once"},{"optionId":"cancel","kind":"reject_once"}]}});
    t.session.read(req.clone()).unwrap();
    let ask = rx.try_recv().unwrap();
    t.session
        .control(
            Some("bot"),
            Control::Answer {
                turn: "turn".into(),
                id: ask["id"].as_str().unwrap().to_owned(),
                decision: claude_hook::Decision::Allow {},
            },
        )
        .unwrap();
    assert_eq!(
        t.cli.try_recv().unwrap()["result"]["outcome"]["optionId"],
        "proceed_once"
    );
    assert!(rx.try_recv().unwrap()["prompt"].is_null());
    req["params"]["options"][1]["optionId"] = json!("proceed_always");
    assert!(prompt::gemini(&req["params"], "/demo", false).is_none());
    for (sid, kind, text) in [
        (&t.sid, "agent_thought_chunk", "hidden"),
        (&t.sid, "agent_message_chunk", "hi"),
        (&"other".into(), "agent_message_chunk", "wrong"),
        (&t.sid, "agent_message_chunk", "!"),
    ] {
        t.session.read(update(sid, kind, text)).unwrap();
    }
    t.session
        .read(json!({"id":3,"result":{"stopReason":"end_turn"}}))
        .unwrap();
    assert_eq!(rx.try_recv().unwrap()["result"]["body"], "hi!");
}
#[test]
fn interrupt_stays_with_the_originating_turn() {
    for provider in [Provider::Gemini, Provider::Codex] {
        let mut t = Test::open(provider);
        let _rx = t.start(true);
        assert!(t
            .session
            .control(
                Some("bot"),
                Control::Escape {
                    turn: Some("old".into())
                }
            )
            .is_err());
        t.session
            .control(
                Some("bot"),
                Control::Escape {
                    turn: Some("turn".into()),
                },
            )
            .unwrap();
        let stop = t.cli.try_recv().unwrap();
        if provider == Provider::Gemini {
            assert_eq!(stop["method"], "session/cancel");
            assert_eq!(stop["params"]["sessionId"], t.sid)
        } else {
            assert_eq!(stop["method"], "turn/interrupt");
            assert_eq!(stop["params"]["turnId"], "T")
        }
    }
}

mod transport;

#[test]
#[ignore = "starts an installed, authenticated CLI and sends one short prompt"]
fn installed_cli_round_trip() {
    let kind = match std::env::var("SM_TEST_ENGINE").as_deref() {
        Ok("codex") => PtyLaunchKind::Codex,
        Ok("gemini") => PtyLaunchKind::Gemini,
        _ => panic!("set SM_TEST_ENGINE to codex or gemini"),
    };
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp
        .path()
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let args = PtySpawnArgs {
        agent_only: true,
        structured: true,
        fork_session_id: None,
        pane_id: "test".into(),
        cwd: Some(cwd.clone()),
        launch_kind: kind,
        resume_session_id: None,
        worktree_name: None,
        cols: 90,
        rows: 20,
    };
    let manager = PtyManager::default();
    let generation = manager.reserve("test").unwrap();
    let (ui, events) = events();
    manager.spawn(args, ui, generation).unwrap();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let ready = events.recv_timeout(Duration::from_secs(60)).unwrap();
        assert_eq!(ready["event"]["kind"], "ready");
        let (turn, rx) = remote(true);
        manager
            .send_agent(
                "test",
                &generation.to_string(),
                &[cwd],
                "Do not use any tools or read or write files. Reply with only SM_OK",
                None,
                turn,
            )
            .unwrap();
        let v = rx.recv_timeout(Duration::from_secs(90)).unwrap();
        assert!(v["result"]["body"]
            .as_str()
            .is_some_and(|s| s.trim() == "SM_OK"));
        assert_eq!(v["result"]["failed"], false);
    }));
    manager.kill("test").unwrap();
    if let Err(err) = result {
        std::panic::resume_unwind(err)
    }
}

#[test]
fn gemini_shell_title_is_not_a_generic_permission() {
    let mut req = json!({"toolCall":{"kind":"execute","toolCallId":"run_shell_command__example","title":"printf demo","content":[{"type":"content","content":{"type":"text","text":"[current working directory /demo]"}}]},"options":[{"optionId":"proceed_once","kind":"allow_once"},{"optionId":"cancel","kind":"reject_once"}]});
    assert!(prompt::gemini(&req, "/demo", false).is_none());
    assert!(prompt::gemini(&req, "/elsewhere", true).is_none());
    assert_eq!(
        prompt::gemini(&req, "/demo", true).unwrap().1["details"],
        "printf demo"
    );
    req["toolCall"]["title"] = json!("cat .env");
    assert!(prompt::gemini(&req, "/demo", true).is_none());
}

#[test]
fn resume_and_fork_check_returned_session_and_directory() {
    for (provider, fork, method, store_field) in [
        (Provider::Codex, false, "thread/resume", "threadId"),
        (Provider::Codex, true, "thread/fork", "threadId"),
        (Provider::Gemini, false, "session/load", "sessionId"),
    ] {
        let (tx, cli) = mpsc::sync_channel(8);
        let (ui, rx) = events();
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let original = Uuid::new_v4().to_string();
        let other = Uuid::new_v4().to_string();
        let mut s =
            Session::new(provider, cwd.clone(), Some(original.clone()), fork, tx, ui).unwrap();
        s.read(json!({"id":1,"result":{}})).unwrap();
        let v = cli.try_iter().last().unwrap();
        assert_eq!(v["method"], method);
        assert_eq!(v["params"][store_field], original);
        assert_eq!(v["params"]["cwd"], cwd);
        let reply = |sid: &str, dir: &str| json!({"id":2,"result":{"cwd":dir,"thread":{"id":sid},"sessionId":sid}});
        let (valid, wrong) = if fork {
            (&other, &original)
        } else {
            (&original, &other)
        };
        assert!(s.read(reply(wrong, &cwd)).is_err());
        if provider == Provider::Codex {
            assert!(s.read(reply(valid, "not-a-directory")).is_err());
        }
        assert!(rx.try_recv().is_err());
        s.read(reply(valid, &cwd)).unwrap();
        assert_eq!(rx.try_recv().unwrap()["event"]["sessionId"], *valid);
    }
}

#[test]
fn cancel_pending_gemini_permission_unblocks_client_without_granting() {
    let mut t = Test::open(Provider::Gemini);
    let rx = t.start(true);
    t.session.read(json!({"method":"session/request_permission","id":"perm","params":{
        "sessionId":t.sid,"toolCall":{"kind":"edit","content":[{"type":"diff","path":"example","oldText":"old","newText":"new"}]},
        "options":[{"optionId":"proceed_once","kind":"allow_once"},{"optionId":"cancel","kind":"reject_once"}]
    }})).unwrap();
    let card = rx.try_recv().unwrap();
    assert_eq!(card["prompt"]["kind"], "permission");
    t.session
        .control(
            Some("bot"),
            Control::Escape {
                turn: Some("turn".into()),
            },
        )
        .unwrap();
    assert_eq!(t.cli.try_recv().unwrap()["method"], "session/cancel");
    let answer = t.cli.try_recv().unwrap();
    assert_eq!(answer["id"], "perm");
    assert_eq!(answer["result"]["outcome"]["outcome"], "cancelled");
    assert_eq!(rx.try_recv().unwrap(), json!({"id":card["id"]}));
    t.session
        .read(json!({"id":3,"result":{"stopReason":"cancelled"}}))
        .unwrap();
    assert_eq!(rx.try_recv().unwrap()["result"]["failed"], true);
}

fn async_question(t: &mut Test, title: &str) {
    t.session.read(json!({"method":"item/completed","params":{
        "threadId":t.sid,"turnId":"T","item":{"type":"agentMessage","phase":"final_answer",
        "delivery":"async","text":title,"questions":[{"title":title,"options":["blue","green"]}]}
    }})).unwrap();
    t.session.read(json!({"method":"item/completed","params":{
        "threadId":t.sid,"turnId":"T","item":{"type":"agentMessage","phase":"final_answer","text":""}
    }})).unwrap();
    t.finish();
}

#[test]
fn codex_async_question_survives_empty_final_and_continues_the_original_thread() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    async_question(&mut t, "Which color?");
    let event = rx.try_recv().unwrap();
    let q = &event["prompt"]["questions"][0];
    assert_eq!(q["question"], "Which color?");
    assert_eq!(q["options"][1]["label"], "green");
    assert_eq!(q["custom"], true);
    assert!(rx.try_recv().is_err());
    assert!(t.session.submit("wrong turn", None, None).is_err());
    let answer = || Control::Answer {
        turn: "turn".into(),
        id: event["id"].as_str().unwrap().to_owned(),
        decision: claude_hook::Decision::Answers {
            values: vec!["green".into()],
        },
    };
    assert!(t.session.control(Some("other"), answer()).is_err());
    t.session.control(Some("bot"), answer()).unwrap();
    assert!(t.session.control(Some("bot"), answer()).is_err());
    assert_eq!(rx.try_recv().unwrap()["id"], event["id"]);
    let next = t.cli.try_recv().unwrap();
    assert_eq!(next["method"], "turn/start");
    assert_eq!(next["params"]["threadId"], t.sid);
    assert!(next["params"]["input"][0]["text"]
        .as_str()
        .unwrap()
        .contains("green"));
    t.session
        .read(json!({"id":next["id"],"result":{"turn":{"id":"new"}}}))
        .unwrap();
    t.finish(); // A late completion from the first turn must not settle the follow-up.
    assert!(rx.try_recv().is_err());
    t.session.read(json!({"method":"item/completed","params":{"threadId":t.sid,"turnId":"new","item":{"type":"agentMessage","phase":"final_answer","text":"green 123"}}})).unwrap();
    t.session.read(json!({"method":"turn/completed","params":{"threadId":t.sid,"turn":{"id":"new","status":"completed"}}})).unwrap();
    assert_eq!(
        rx.try_recv().unwrap()["result"],
        json!({"body":"green 123","failed":false})
    );
}

#[test]
fn codex_async_question_can_be_cancelled_and_sensitive_questions_are_not_forwarded() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    async_question(&mut t, "Which color?");
    let event = rx.try_recv().unwrap();
    t.session
        .control(
            Some("bot"),
            Control::Answer {
                turn: "turn".into(),
                id: event["id"].as_str().unwrap().to_owned(),
                decision: claude_hook::Decision::Cancel {},
            },
        )
        .unwrap();
    assert_eq!(rx.try_recv().unwrap()["id"], event["id"]);
    assert_eq!(rx.try_recv().unwrap()["result"]["failed"], true);
    assert!(t.cli.try_recv().is_err());

    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    async_question(&mut t, "Enter your password");
    let result = rx.try_recv().unwrap();
    assert_eq!(result["result"]["failed"], true);
    assert!(!result.to_string().contains("password"));
}

#[test]
fn codex_async_text_is_not_erased_by_a_later_empty_message() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    for text in ["Hello", ""] {
        t.session
            .read(
                json!({"method":"item/completed","params":{"threadId":t.sid,"turnId":"T","item":{
                "type":"agentMessage","phase":"final_answer","text":text
                }}}),
            )
            .unwrap();
    }
    t.finish();
    assert_eq!(rx.try_recv().unwrap()["result"]["body"], "Hello");
}

#[test]
fn image_blocks_are_native_and_never_echo_bytes_to_the_ui() {
    let image = || InlineImage {
        mime: "image/png",
        data: "TEST_DATA".to_owned(),
    };
    for provider in [Provider::Codex, Provider::Gemini] {
        let mut t = Test::open_with_caps(provider, json!({"promptCapabilities":{"image":true}}));
        let (turn, _events) = remote(true);
        t.session
            .submit("请看图", Some(image()), Some(turn))
            .unwrap();
        let request = t.cli.try_recv().unwrap();
        let parts = if provider == Provider::Codex {
            assert_eq!(request["method"], "turn/start");
            assert_eq!(
                request["params"]["input"][1],
                json!({"type":"image","url":"data:image/png;base64,TEST_DATA"})
            );
            &request["params"]["input"]
        } else {
            assert_eq!(request["method"], "session/prompt");
            assert_eq!(
                request["params"]["prompt"][1],
                json!({"type":"image","mimeType":"image/png","data":"TEST_DATA"})
            );
            &request["params"]["prompt"]
        };
        assert_eq!(parts[0], json!({"type":"text","text":"请看图"}));
        let ui = t.ui.try_recv().unwrap();
        assert_eq!(ui["event"]["kind"], "start");
        assert!(!ui.to_string().contains("TEST_DATA"));
    }
    let mut t = Test::open(Provider::Gemini);
    let (turn, _events) = remote(true);
    assert!(t
        .session
        .submit("请看图", Some(image()), Some(turn))
        .unwrap_err()
        .starts_with("[image]"));
    assert!(t.cli.try_recv().is_err());
    assert!(t.ui.try_recv().is_err());
    t.start(true);
}
