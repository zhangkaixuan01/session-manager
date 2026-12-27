//! Turn-scoped answers and cancellation. The CLI owns outstanding prompts
//! until resolution, completion or successful interrupt acknowledgement.
use super::{Interrupt, Session, INTERRUPTED, INTERRUPT_UNCONFIRMED, STALE};
use crate::model::Result;
use crate::pty::{
    claude_hook::{Control, Decision},
    input::Receipt,
};
use serde_json::json;
use std::time::Duration;
use tokio::sync::oneshot;

impl Session {
    pub(super) fn discard_expired_interrupt(&mut self) {
        // Dropping a timed-out receipt revokes only that request. Old replies
        // can never satisfy the next attempt or invalidate its prompts.
        if let Some(a) = &mut self.active {
            if a.interrupt.as_ref().is_some_and(|s| s.notify.is_closed()) {
                a.interrupt = None;
            }
        }
    }
    pub fn control(&mut self, link: Option<&str>, action: Control) -> Result<Receipt> {
        self.discard_expired_interrupt();
        let a = self.active.as_ref().ok_or(STALE)?;
        if link.is_some() && link != a.remote.as_ref().map(|t| t.link.as_str()) {
            return Err(STALE.into());
        }
        match action {
            Control::Escape { turn: Some(turn) } if turn == a.key => self.stop(),
            Control::Finish { turn } if turn == a.key => {
                self.active.as_mut().unwrap().remote = None;
                Ok(Receipt::Ready)
            }
            Control::Answer { turn, id, decision } if turn == a.key && !a.stopped => {
                if link.is_some() && !a.remote.as_ref().is_some_and(|t| t.allow_prompts) {
                    return Err(STALE.into());
                }
                let p = a
                    .pending
                    .get(&id)
                    .filter(|p| link.is_none() || p.start.elapsed() < Duration::from_secs(300))
                    .ok_or(STALE)?;
                if a.interrupt.is_some() {
                    return Err("[interrupt-unconfirmed] 中断请求正在处理中，请稍后核对。".into());
                }
                let cancel = matches!(decision, Decision::Cancel {});
                let response = p.response(&decision)?;
                // Cancel the turn itself. Sending a separate cancel decision
                // first would invalidate the prompt even if interrupt fails.
                if cancel && self.codex() {
                    return self.stop();
                }
                if p.rpc_id.is_null() {
                    let Decision::Answers { values } = decision else {
                        return Err(STALE.into());
                    };
                    return self
                        .continue_with_answers(&id, values, link.is_some())
                        .map(|_| Receipt::Ready);
                }
                self.send(json!({"id":p.rpc_id,"result":response}))?;
                self.remove(&id);
                if cancel {
                    return self.stop();
                }
                Ok(Receipt::Ready)
            }
            _ => Err(STALE.into()),
        }
    }
    // Async questions do not block the model. Wait for turn/completed before
    // offering a continuation. Keep the same pane, receipt and turn key, so
    // replies cannot be redirected by a later switch in the Feishu chat.
    fn continue_with_answers(&mut self, id: &str, values: Vec<String>, remote: bool) -> Result<()> {
        let text = format!("用户按问题顺序回答\n{}", json!(values));
        if !crate::pty::valid_remote_text(&text) {
            // Only a preflight rejection is safe to correct on the same prompt.
            // Never offer another submission after a transport failure.
            let tag = if remote { "[answer-rejected] " } else { "" };
            return Err(format!(
                "{tag}回答合计超过 8 KiB，未提交。请精简后重新回答。"
            ));
        }
        let request = self.next;
        self.send(json!({"id":request,"method":"turn/start","params":{
            "threadId":self.id,"input":[{"type":"text","text":text}]
        }}))?;
        self.next += 1;
        self.remove(id);
        let a = self.active.as_mut().ok_or(STALE)?;
        a.request = request;
        a.response.clear();
        Ok(())
    }
    pub(super) fn request_interrupt(&self, id: u64, turn: &str) -> Result<()> {
        self.send(
            json!({"id":id,"method":"turn/interrupt","params":{"threadId":self.id,"turnId":turn}}),
        )
        .map_err(|_| INTERRUPT_UNCONFIRMED.into())
    }
    fn stop(&mut self) -> Result<Receipt> {
        let a = self.active.as_ref().ok_or(STALE)?;
        if a.stopped || a.interrupt.is_some() {
            return Err(STALE.into());
        }
        if a.pending.values().any(|p| p.rpc_id.is_null()) {
            self.finish(Some(INTERRUPTED));
            return Ok(Receipt::Ready);
        }
        if self.codex() {
            let id = self.next;
            let (notify, ack) = oneshot::channel();
            if let Some(turn) = &a.turn_id {
                self.request_interrupt(id, turn)?;
            }
            self.next += 1;
            self.active.as_mut().unwrap().interrupt = Some(Interrupt { id, notify });
            return Ok(Receipt::Interrupt(ack));
        }
        self.send(json!({"method":"session/cancel","params":{"sessionId":self.id}}))?;
        // ACP may not unblock a permission request on session/cancel alone.
        for id in a.pending.keys().cloned().collect::<Vec<_>>() {
            let req = &self.active.as_ref().ok_or(STALE)?.pending[&id];
            self.send(json!({"id":req.rpc_id,"result":req.response(&Decision::Cancel{})?}))?;
            self.remove(&id)
        }
        self.active.as_mut().unwrap().stopped = true;
        Ok(Receipt::Ready)
    }
    pub(super) fn interrupt_result(&mut self, accepted: bool) {
        let Some(active) = &mut self.active else {
            return;
        };
        let Some(stop) = active.interrupt.take() else {
            return;
        };
        if !accepted {
            let _ = stop.notify.send(Err(INTERRUPT_UNCONFIRMED.into()));
            return;
        }
        active.stopped = true;
        for id in active.pending.keys().cloned().collect::<Vec<_>>() {
            self.remove(&id)
        }
        let _ = stop.notify.send(Ok(()));
    }
}
