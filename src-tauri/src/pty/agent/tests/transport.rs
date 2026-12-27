use super::*;

fn interrupt() -> Control {
    Control::Escape {
        turn: Some("turn".to_owned()),
    }
}

#[test]
fn codex_async_answers_can_be_corrected_only_on_the_original_prompt() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    t.session
        .read(json!({"method":"item/completed","params":{
            "threadId":t.sid,"turnId":"T","item":{"type":"agentMessage","phase":"final_answer",
            "delivery":"async","questions":[{"title":"A?"},{"title":"B?"},{"title":"C?"}]}
        }}))
        .unwrap();
    t.finish();
    let prompt = rx.try_recv().unwrap();
    let answer = |values| Control::Answer {
        turn: "turn".into(),
        id: prompt["id"].as_str().unwrap().to_owned(),
        decision: claude_hook::Decision::Answers { values },
    };
    // All three answers fit their individual limits. Count UTF-8 bytes in the
    // complete continuation including the question header and JSON framing.
    let mut values = vec!["文".repeat(900); 3];
    let room = 8192 - format!("用户按问题顺序回答\n{}", json!(values)).len();
    values[0].push_str(&"a".repeat(room));
    let mut oversized = values.clone();
    oversized[0].push('x');
    let rejected = t
        .session
        .control(Some("bot"), answer(oversized.clone()))
        .err()
        .unwrap();
    assert!(rejected.starts_with("[answer-rejected] "));
    let local = t.session.control(None, answer(oversized)).err().unwrap();
    assert_eq!(rejected, format!("[answer-rejected] {local}"));
    assert!(rx.try_recv().is_err());
    assert!(t.cli.try_recv().is_err());

    assert!(t
        .session
        .control(Some("other"), answer(values.clone()))
        .is_err());
    t.session
        .control(Some("bot"), answer(values.clone()))
        .unwrap();
    assert_eq!(rx.try_recv().unwrap(), json!({"id":prompt["id"]}));
    let next = t.cli.try_recv().unwrap();
    assert_eq!(next["method"], "turn/start");
    assert_eq!(next["params"]["threadId"], t.sid);
    assert_eq!(
        next["params"]["input"][0]["text"].as_str().unwrap().len(),
        8192
    );
    assert!(t.session.control(Some("bot"), answer(values)).is_err());
    assert!(t.cli.try_recv().is_err());
}

#[tokio::test]
async fn rejected_codex_interruption_keeps_the_original_approval_actionable() {
    for from_card in [false, true] {
        let mut t = Test::open(Provider::Codex);
        let rx = t.start(true);
        t.cmd();
        let card = rx.try_recv().unwrap();
        let answer = |decision| Control::Answer {
            turn: "turn".into(),
            id: card["id"].as_str().unwrap().to_owned(),
            decision,
        };
        let stop = if from_card {
            answer(claude_hook::Decision::Cancel {})
        } else {
            interrupt()
        };
        let pending = t.session.control(Some("bot"), stop).unwrap();
        let request = t.cli.try_recv().unwrap();
        assert_eq!(request["method"], "turn/interrupt");
        assert!(t.cli.try_recv().is_err());
        assert!(rx.try_recv().is_err());
        assert!(t
            .session
            .control(None, answer(claude_hook::Decision::Allow {}))
            .is_err());
        t.session
            .read(json!({"id":request["id"],"error":{"code":-1}}))
            .unwrap();
        assert_eq!(
            pending.wait().await.unwrap_err(),
            input::INTERRUPT_UNCONFIRMED
        );
        assert!(rx.try_recv().is_err());
        t.session
            .control(Some("bot"), answer(claude_hook::Decision::Deny {}))
            .unwrap();
        let reply = t.cli.try_recv().unwrap();
        assert_eq!(reply["id"], 27);
        assert_eq!(reply["result"]["decision"], "decline");
        assert_eq!(rx.try_recv().unwrap()["id"], card["id"]);
    }
}

#[tokio::test]
async fn timed_out_interrupt_cannot_settle_a_retry_or_clear_approvals() {
    let mut t = Test::open(Provider::Codex);
    let rx = t.start(true);
    t.cmd();
    let card = rx.try_recv().unwrap();
    drop(t.session.control(Some("bot"), interrupt()).unwrap()); // timeout drops the receiver
    let old = t.cli.try_recv().unwrap();
    let retry = t.session.control(None, interrupt()).unwrap();
    let new = t.cli.try_recv().unwrap();
    assert_ne!(old["id"], new["id"]);
    t.session.read(json!({"id":old["id"],"result":{}})).unwrap();
    assert!(rx.try_recv().is_err());
    t.session.read(json!({"id":new["id"],"result":{}})).unwrap();
    retry.wait().await.unwrap();
    assert_eq!(rx.try_recv().unwrap()["id"], card["id"]);
    // Accepting an interrupt does not prove how this task ended.
    assert!(rx.try_recv().is_err());
    t.finish();
    assert_eq!(rx.try_recv().unwrap()["result"]["failed"], false);
}

#[tokio::test]
async fn early_interrupt_waits_for_the_turn_id_and_completion_beats_late_ack() {
    for status in ["completed", "interrupted"] {
        let mut t = Test::open(Provider::Codex);
        let (turn, rx) = remote(true);
        t.session.submit("question", None, Some(turn)).unwrap();
        let start = t.cli.try_recv().unwrap();
        let pending = t.session.control(None, interrupt()).unwrap();
        assert!(t.cli.try_recv().is_err());
        t.session
            .read(json!({"id":start["id"],"result":{"turn":{"id":"T"}}}))
            .unwrap();
        let stop = t.cli.try_recv().unwrap();
        assert_eq!(stop["params"]["turnId"], "T");
        t.session.read(json!({"method":"turn/completed","params":{"threadId":t.sid,"turn":{"id":"T","status":status}}})).unwrap();
        let cancelled = status == "interrupted";
        assert_eq!(pending.wait().await.is_ok(), cancelled);
        assert_eq!(
            rx.try_recv().unwrap()["result"]["cancelled"] == true,
            cancelled
        );
        t.session
            .read(json!({"id":stop["id"],"error":{"code":-1}}))
            .unwrap();
        assert!(rx.try_recv().is_err());
    }
}

#[test]
fn failed_writer_ends_pending_turn_and_blocks_further_sends_without_replay() {
    for provider in [Provider::Gemini, Provider::Codex] {
        let mut t = Test::open(provider);
        let rx = t.start(true);
        let state = Arc::new(Mutex::new(t.session));
        let (tx, packets) = mpsc::sync_channel(1);
        tx.try_send(json!({"command":"test"})).unwrap();
        write_packets(&mut [0u8; 1][..], packets, Arc::downgrade(&state));
        assert!(tx.try_send(json!(null)).is_err());
        let result = rx.try_recv().unwrap();
        assert_eq!(result["result"]["failed"], true);
        assert_eq!(result["result"]["body"], INPUT_ERROR);
        assert_eq!(t.ui.try_recv().unwrap()["event"]["kind"], "end");
        assert_eq!(t.ui.try_recv().unwrap()["event"]["kind"], "error");
        let mut session = state.lock().unwrap();
        session
            .read(json!({"id":3,"result":{"stopReason":"end_turn"}}))
            .unwrap();
        assert!(session.submit("next", None, None).is_err());
        assert!(t.cli.try_recv().is_err());
        assert!(rx.try_recv().is_err());
    }
}
