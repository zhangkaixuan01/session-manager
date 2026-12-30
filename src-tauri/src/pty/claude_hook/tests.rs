use super::*;
use std::{
    io::{Read, Write},
    net::TcpStream,
    sync::mpsc,
};
use tauri::ipc::InvokeResponseBody;

fn request(tool: &str, input: Value) -> Value {
    json!({"hook_event_name":"PermissionRequest","cwd":"/demo","tool_name":tool,"tool_input":input})
}
fn connect(h: &Hook, body: Value) -> TcpStream {
    let settings: Value = serde_json::from_slice(&std::fs::read(h.path()).unwrap()).unwrap();
    let url = reqwest::Url::parse(
        settings["hooks"][body["hook_event_name"].as_str().unwrap()][0]["hooks"][0]["url"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(url.host_str(), Some("127.0.0.1"));
    let mut s = TcpStream::connect(("127.0.0.1", url.port().unwrap())).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let body = body.to_string();
    write!(s,"POST {} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",url.path(),body.len(),body).unwrap();
    s
}
fn response(mut s: TcpStream) -> Value {
    let mut text = String::new();
    s.read_to_string(&mut text).unwrap();
    serde_json::from_str(text.split_once("\r\n\r\n").unwrap().1).unwrap()
}
fn arm(h: &Hook) -> impl Fn() -> Value {
    let rx = arm_with(h, true, true);
    move || rx.recv_timeout(Duration::from_secs(4)).unwrap()
}
fn arm_with(h: &Hook, preview: bool, allow_prompts: bool) -> mpsc::Receiver<Value> {
    let (tx, rx) = mpsc::channel();
    h.arm(Some(Turn {
        preview,
        allow_prompts,
        link: "link".into(),
        key: "turn".into(),
        events: Channel::new(move |event| {
            if let InvokeResponseBody::Json(s) = event {
                tx.send(serde_json::from_str::<Value>(&s).unwrap()).unwrap();
            }
            Ok(())
        }),
    }));
    rx
}

#[test]
fn stop_requires_a_matching_remote_submission_and_main_session() {
    let h = Hook::start("/demo".into()).unwrap();
    let submit = json!({"hook_event_name":"UserPromptSubmit","session_id":"S","cwd":"/demo","prompt":"one\r\ntwo"});
    let stop = json!({"hook_event_name":"Stop","session_id":"S","cwd":"/demo","last_assistant_message":"final"});
    let send = |v| assert_eq!(response(connect(&h, v)), json!({}));
    h.paste("one\ntwo");
    let rx = arm_with(&h, true, false);
    send(stop.clone());
    send(request("Bash", json!({"command":"printf hello"})));
    send(submit.clone());
    assert_eq!(rx.try_recv().unwrap()["claudeTurn"]["phase"], "started");
    for (k, v) in [
        ("agent_id", "child"),
        ("session_id", "other"),
        ("cwd", "/other"),
    ] {
        let mut invalid = stop.clone();
        invalid[k] = json!(v);
        send(invalid);
    }
    assert!(rx.try_recv().is_err());
    send(stop.clone());
    send(stop.clone());
    assert_eq!(
        rx.try_recv().unwrap()["claudeTurn"],
        json!({"phase":"finished","sessionId":"S","body":"final"})
    );
    assert!(rx.try_recv().is_err());

    for (paste, phase) in [("different", "discarded"), ("one\ntwo", "started")] {
        h.paste(paste);
        let rx = arm_with(&h, true, true);
        send(submit.clone());
        assert_eq!(rx.try_recv().unwrap()["claudeTurn"]["phase"], phase);
        if phase == "started" {
            send(submit.clone());
            assert_eq!(rx.try_recv().unwrap()["claudeTurn"]["phase"], "discarded");
        }
        send(stop.clone());
        assert!(rx.try_recv().is_err());
    }
}

#[test]
fn status_only_failure_and_local_takeover_never_share_claude_text() {
    let h = Hook::start("/demo".into()).unwrap();
    for (event, phase, preview) in [
        ("Stop", "finished", false),
        ("StopFailure", "failed", true),
        ("Stop", "local", true),
    ] {
        h.paste("same");
        let rx = arm_with(&h, preview, false);
        response(connect(
            &h,
            json!({"hook_event_name":"UserPromptSubmit","session_id":"S","cwd":"/demo","prompt":"same"}),
        ));
        assert_eq!(rx.try_recv().unwrap()["claudeTurn"]["phase"], "started");
        if phase == "local" {
            h.arm(None);
        }
        response(connect(
            &h,
            json!({"hook_event_name":event,"session_id":"S","cwd":"/demo","last_assistant_message":"private"}),
        ));
        if phase == "local" {
            assert!(rx.try_recv().is_err());
        } else {
            assert_eq!(
                rx.try_recv().unwrap()["claudeTurn"],
                json!({"phase":phase,"sessionId":"S"})
            );
        }
    }
}

#[test]
fn only_one_live_turn_can_answer_the_exact_request() {
    let h = Hook::start("/demo".into()).unwrap();
    let req = request("Bash", json!({"command":"printf hello"}));
    assert_eq!(response(connect(&h, req.clone())), json!({}));
    let event = arm(&h);
    let conn = connect(&h, req);
    let e = event();
    let id = e["id"].as_str().unwrap();
    assert_eq!(e["prompt"]["details"], "printf hello");
    assert!(h.answer("other", "turn", id, Decision::Allow {}).is_err());
    assert!(h.answer("link", "old", id, Decision::Allow {}).is_err());
    assert!(h
        .answer("link", "turn", "other", Decision::Allow {})
        .is_err());
    assert!(h
        .answer(
            "link",
            "turn",
            id,
            Decision::Answers {
                values: vec!["x".into()]
            }
        )
        .is_err());
    h.answer("link", "turn", id, Decision::Allow {}).unwrap();
    assert!(h.answer("link", "turn", id, Decision::Allow {}).is_err());
    assert_eq!(
        response(conn)["hookSpecificOutput"]["decision"],
        json!({"behavior":"allow"})
    );
    assert_eq!(event(), json!({"id":id}));
}

#[test]
fn claude_cancellation_and_local_input_revoke_pending_request() {
    let h = Hook::start("/demo".into()).unwrap();
    let event = arm(&h);
    for local in [false, true] {
        let conn = connect(&h, request("Bash", json!({"command":"whoami"})));
        let e = event();
        if local {
            h.arm(None);
            assert_eq!(response(conn), json!({}))
        } else {
            drop(conn)
        }
        assert_eq!(event(), json!({"id":e["id"]}));
        assert!(h
            .answer(
                "link",
                "turn",
                e["id"].as_str().unwrap(),
                Decision::Allow {}
            )
            .is_err());
    }
}

#[test]
fn custom_answers_return_as_data_and_retain_the_original_questions() {
    let h = Hook::start("/demo".into()).unwrap();
    let event = arm(&h);
    let input =
        json!({"questions":[{"question":"Color?","options":[{"label":"blue"},{"label":"red"}]}]});
    let conn = connect(&h, request("AskUserQuestion", input.clone()));
    let e = event();
    let id = e["id"].as_str().unwrap();
    assert!(h.answer("link", "turn", id, Decision::Allow {}).is_err());
    assert!(h
        .answer(
            "link",
            "turn",
            id,
            Decision::Answers {
                values: vec!["\x1b".into()]
            }
        )
        .is_err());
    h.answer(
        "link",
        "turn",
        id,
        Decision::Answers {
            values: vec!["青柠色".into()],
        },
    )
    .unwrap();
    let d = &response(conn)["hookSpecificOutput"]["decision"];
    assert_eq!(d["updatedInput"]["questions"], input["questions"]);
    assert_eq!(d["updatedInput"]["answers"], json!({"Color?":"青柠色"}));
    assert!(d.get("updatedPermissions").is_none());
    event();
}

#[test]
fn unsupported_or_sensitive_requests_are_left_to_the_console() {
    for req in [
        request("ExitPlanMode", json!({})),
        request("Bash", json!({"command":"printenv API_KEY"})),
        request(
            "Bash",
            json!({"command":"hello","dangerouslyDisableSandbox":true}),
        ),
        request("Bash", json!({"command":"a".repeat(1700)})),
        request("Read", json!({"file_path":"/demo/.env.local"})),
        request("AskUserQuestion", json!({"questions":[]})),
        request(
            "AskUserQuestion",
            json!({"questions":[{"question":"password?","options":[{"label":"a"},{"label":"b"}]}]}),
        ),
    ] {
        assert!(describe(&req, "/demo").is_none())
    }
    assert!(describe(&request("Bash", json!({"command":"pwd"})), "/other").is_none());
    assert!(serde_json::from_value::<Control>(json!({"kind":"escape"})).is_ok());
    assert!(serde_json::from_value::<Control>(
        json!({"kind":"answer","turn":"a","id":"b","decision":{"kind":"allow"}})
    )
    .is_ok());
    assert!(
        serde_json::from_value::<Control>(json!({"kind":"escape","text":"arbitrary"})).is_err()
    );
}

#[test]
fn a_replaced_claude_submission_revokes_approvals_too() {
    let h = Hook::start("/demo".into()).unwrap();
    h.paste("remote");
    let event = arm(&h);
    let submit = |text| {
        response(connect(
            &h,
            json!({"hook_event_name":"UserPromptSubmit","cwd":"/demo",
            "session_id":"A","prompt":text}),
        ));
    };
    submit("remote");
    assert_eq!(event()["claudeTurn"]["phase"], "started");
    let mut req = request("Read", json!({"file_path":"README.md"}));
    req["session_id"] = json!("B");
    assert_eq!(response(connect(&h, req.clone())), json!({}));
    req["session_id"] = json!("A");
    let pending = connect(&h, req.clone());
    let id = event()["id"].as_str().unwrap().to_owned();
    submit("local");
    assert!(h.answer("link", "turn", &id, Decision::Allow {}).is_err());
    assert_eq!(response(pending), json!({}));
    assert_eq!(response(connect(&h, req)), json!({}));
}
