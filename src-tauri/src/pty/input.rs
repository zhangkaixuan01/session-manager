//! Queue admission is distinct from writing to the PTY, and writing a
//! turn/interrupt request is distinct from the CLI accepting it. Never wait
//! for either acknowledgement while holding the process table or session lock.
use super::{claude_hook, valid_remote_text, Endpoint, PtyEntry, PtyManager};
use crate::model::Result;
use std::{
    io::{self, Write},
    sync::mpsc::{self, Receiver, SyncSender},
    time::Duration,
};
use tokio::{sync::oneshot, time::timeout};

pub(super) const INPUT_ERROR: &str = "终端写入失败，执行结果未知。请在本机核对，不要重复提交。";
pub(super) const INTERRUPT_UNCONFIRMED: &str =
    "[interrupt-unconfirmed] CLI 未确认中断，请核对本机状态后重试。";

pub(super) enum Receipt {
    Ready,
    Write(oneshot::Receiver<()>),
    Interrupt(oneshot::Receiver<Result<()>>),
}

impl Receipt {
    pub(super) async fn wait(self) -> Result<()> {
        const LIMIT: Duration = Duration::from_secs(5);
        match self {
            Self::Ready => Ok(()),
            Self::Write(rx) => match timeout(LIMIT, rx).await {
                Ok(Ok(())) => Ok(()),
                _ => Err(INPUT_ERROR.into()),
            },
            Self::Interrupt(rx) => match timeout(LIMIT, rx).await {
                Ok(Ok(result)) => result,
                _ => Err(INTERRUPT_UNCONFIRMED.into()),
            },
        }
    }
}

pub(super) struct Input {
    bytes: Vec<u8>,
    written: Option<oneshot::Sender<()>>,
}

impl Input {
    pub(super) fn local(bytes: Vec<u8>) -> Self {
        Self {
            bytes,
            written: None,
        }
    }

    pub(super) fn remote(tx: &SyncSender<Self>, bytes: Vec<u8>) -> Result<Receipt> {
        let (written, rx) = oneshot::channel();
        tx.try_send(Self {
            bytes,
            written: Some(written),
        })
        .map_err(|_| "终端繁忙或已断开")?;
        Ok(Receipt::Write(rx))
    }
}

pub(super) fn write_loop(mut writer: impl Write, rx: Receiver<Input>) -> io::Result<()> {
    for chunk in rx {
        // A timed-out remote key (especially Enter) must not fire when a
        // congested writer eventually catches up.
        if chunk
            .written
            .as_ref()
            .is_some_and(oneshot::Sender::is_closed)
        {
            continue;
        }
        writer.write_all(&chunk.bytes)?;
        writer.flush()?;
        if let Some(written) = chunk.written {
            let _ = written.send(());
        }
    }
    Ok(())
}

impl PtyManager {
    pub(crate) async fn remote_input(
        &self,
        pane_id: &str,
        generation: &str,
        projects: &[String],
        text: Option<&str>,
        turn: Option<claude_hook::Turn>,
    ) -> Result<()> {
        let data = match text {
            Some(t) if valid_remote_text(t) => {
                format!("\x1b[200~{t}\x1b[201~")
            }
            Some(_) => return Err("只支持普通任务文本".into()),
            None => "\r".into(),
        };
        let armed = turn.as_ref().map(|t| (t.link.clone(), t.key.clone()));
        let receipt = self
            .with_remote(pane_id, generation, projects, |entry| {
                let Endpoint::Terminal(entry) = &entry.io else {
                    return Err("禁止向协议会话写入按键".into());
                };
                if let Some(hook) = &entry.hook {
                    if let Some(text) = text {
                        hook.paste(text);
                    } else {
                        hook.arm(turn);
                    }
                }
                Input::remote(&entry.input_tx, data.into_bytes()).inspect_err(|_| {
                    if let Some(hook) = &entry.hook {
                        hook.arm(None);
                    }
                })
            })
            // Only a synchronous refusal before queue insertion is safe to retry.
            // A lost IPC response or failed PTY write has an unknown outcome.
            .map_err(|err| format!("[not-enqueued] {err}"))?;
        let result = receipt.wait().await;
        if result.is_err() {
            if let Some((link, key)) = armed {
                // Only disarm the hook for this exact window and request.
                if let Ok(entries) = self.entries.lock() {
                    if let Some(Endpoint::Terminal(io)) = entries
                        .get(pane_id)
                        .filter(|entry| entry.generation.to_string() == generation)
                        .map(|entry| &entry.io)
                    {
                        if let Some(hook) = &io.hook {
                            hook.finish(&link, &key);
                        }
                    }
                }
            }
        }
        result
    }

    pub(crate) async fn remote_control(
        &self,
        pane_id: &str,
        generation: &str,
        projects: &[String],
        link: &str,
        action: claude_hook::Control,
    ) -> Result<()> {
        use claude_hook::Control;
        self.with_remote(pane_id, generation, projects, |entry| {
            let entry = match &entry.io {
                Endpoint::Agent(a) => return a.control(Some(link), action),
                Endpoint::Terminal(io) => io,
            };
            match action {
                Control::Escape { .. } => {
                    let receipt = Input::remote(&entry.input_tx, vec![0x1b])?;
                    if let Some(hook) = &entry.hook {
                        hook.arm(None)
                    }
                    Ok(receipt)
                }
                Control::Finish { turn } => {
                    if let Some(hook) = &entry.hook {
                        hook.finish(link, &turn)
                    }
                    Ok(Receipt::Ready)
                }
                Control::Answer { turn, id, decision } => entry
                    .hook
                    .as_ref()
                    .ok_or("本机没有可回答的请求")?
                    .answer(link, &turn, &id, decision)
                    .map(|_| Receipt::Ready),
            }
        })?
        .wait()
        .await
    }

    pub(super) fn with_remote<T>(
        &self,
        pane_id: &str,
        generation: &str,
        projects: &[String],
        run: impl FnOnce(&PtyEntry) -> Result<T>,
    ) -> Result<T> {
        let entries = self.entries.lock().map_err(|_| "终端状态锁异常")?;
        let entry = entries
            .get(pane_id)
            .filter(|p| {
                p.generation.to_string() == generation
                    && p.remote_dir
                        .as_ref()
                        .is_some_and(|dir| projects.contains(dir) && dir == &p.cwd)
            })
            .ok_or("目标窗格已变化")?;
        self.note_input()?;
        run(entry)
    }

    pub fn write(&self, pane_id: &str, data: &str) -> Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let map = self.entries.lock().map_err(|_| "终端状态锁异常")?;
        let Some(entry) = map.get(pane_id) else {
            return Err("终端会话不存在或已关闭".into());
        };
        let Endpoint::Terminal(entry) = &entry.io else {
            return Err("请使用会话输入框".into());
        };
        self.note_terminal_write(data)?;
        // Invalidate open decisions before a local submit/cancel can race a callback.
        if data.contains(['\r', '\n', '\x03']) || data == "\x1b" {
            if let Some(hook) = &entry.hook {
                hook.arm(None)
            }
        }
        entry
            .input_tx
            .try_send(Input::local(data.as_bytes().to_vec()))
            .map_err(|e| match e {
                mpsc::TrySendError::Full(_) => "终端繁忙，未发送输入，请重试".into(),
                mpsc::TrySendError::Disconnected(_) => "终端输入通道已关闭".into(),
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remote_receipts_track_flush_and_discard_expired_keys() {
        let (tx, rx) = mpsc::sync_channel(3);
        tx.try_send(Input::local(b"a".to_vec())).unwrap();
        let ok = Input::remote(&tx, b"b".to_vec()).unwrap();
        drop(Input::remote(&tx, vec![13]).unwrap());
        assert!(Input::remote(&tx, b"c".to_vec()).is_err());
        drop(tx);
        let mut bytes = Vec::new();
        write_loop(&mut bytes, rx).unwrap();
        ok.wait().await.unwrap();
        assert_eq!(bytes, b"ab");
    }

    #[tokio::test]
    async fn partial_write_and_flush_failure_never_claim_success_or_allow_replay() {
        struct Broken(Vec<u8>);
        impl Write for Broken {
            fn write(&mut self, data: &[u8]) -> io::Result<usize> {
                if !self.0.is_empty() {
                    return Err(io::ErrorKind::BrokenPipe.into());
                }
                self.0.push(data[0]);
                Ok(1)
            }
            fn flush(&mut self) -> io::Result<()> {
                Err(io::ErrorKind::BrokenPipe.into())
            }
        }
        for data in [b"a".to_vec(), b"ab".to_vec()] {
            let (tx, rx) = mpsc::sync_channel(4);
            let first = Input::remote(&tx, data).unwrap();
            let second = Input::remote(&tx, vec![13]).unwrap();
            let mut writer = Broken(Vec::new());
            assert!(write_loop(&mut writer, rx).is_err());
            for receipt in [first, second] {
                assert_eq!(receipt.wait().await.unwrap_err(), INPUT_ERROR);
            }
            assert_eq!(writer.0, b"a");
            assert!(Input::remote(&tx, vec![13]).is_err());
        }
    }
}
