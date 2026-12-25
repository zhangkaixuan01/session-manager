mod clipboard;
mod inspect;
mod launch;
mod stream;

pub use clipboard::{cleanup_old_pastes, paste_temp_dir, save_rgba_png};

use crate::model::{Provider, Result};
use chrono::Utc;
use inspect::{collect_descendants, is_ignored_helper_process};
use launch::{build_agent_command, build_platform_command, resolve_cwd};
use portable_pty::{native_pty_system, ChildKiller, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;
use stream::decode_utf8_streaming;
use tauri::ipc::Channel;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PtyLaunchKind {
    Shell,
    Claude,
    ClaudeWorktree,
    Codex,
    Gemini,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnArgs {
    pub pane_id: String,
    pub cwd: Option<String>,
    pub launch_kind: PtyLaunchKind,
    pub resume_session_id: Option<String>,
    pub worktree_name: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnResult {
    pub pane_id: String,
    pub shell_label: String,
    pub effective_cwd: String,
    pub cwd_fallback: bool,
    pub pid: Option<u32>,
    pub spawned_at_ms: i64,
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PtyEvent {
    Output { text: String },
    Exit { code: Option<u32> },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyInspectResult {
    pub alive: bool,
    pub has_running_children: bool,
    pub child_names: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedSession {
    pub provider_id: Provider,
    pub session_id: String,
    pub source_path: String,
    pub title: Option<String>,
}

struct PtyEntry {
    generation: Uuid,
    master: Box<dyn MasterPty + Send>,
    /// Non-blocking handoff to this pane's dedicated writer thread. Writing directly while
    /// holding `entries` would freeze every pane (and the IPC thread) whenever a busy CLI
    /// stops draining stdin and the ConPTY / tty input buffer fills up.
    input_tx: mpsc::SyncSender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    cwd: String,
    spawned_at_ms: i64,
}

#[derive(Default)]
pub struct PtyManager {
    pending: Mutex<HashMap<String, Uuid>>,
    entries: Arc<Mutex<HashMap<String, PtyEntry>>>,
}

impl PtyManager {
    pub fn reserve(&self, pane_id: &str) -> Result<Uuid> {
        let mut pending = self.pending.lock().map_err(|_| "终端启动锁异常")?;
        if pending.contains_key(pane_id)
            || self
                .entries
                .lock()
                .map_err(|_| "终端状态锁异常")?
                .contains_key(pane_id)
        {
            return Err("终端已启动或正在启动".into());
        }
        let generation = Uuid::new_v4();
        pending.insert(pane_id.to_owned(), generation);
        Ok(generation)
    }

    pub fn spawn(
        &self,
        args: PtySpawnArgs,
        on_event: Channel<PtyEvent>,
        generation: Uuid,
    ) -> Result<PtySpawnResult> {
        let id = args.pane_id.clone();
        let result = self.start(args, on_event, generation);
        if let Ok(mut pending) = self.pending.lock() {
            if pending.get(&id) == Some(&generation) {
                pending.remove(&id);
            }
        }
        result
    }

    fn start(
        &self,
        args: PtySpawnArgs,
        on_event: Channel<PtyEvent>,
        generation: Uuid,
    ) -> Result<PtySpawnResult> {
        let (cwd_path, cwd_fallback) = resolve_cwd(args.cwd.as_deref())?;
        let effective_cwd = cwd_path.to_string_lossy().into_owned();
        let agent_cmd = build_agent_command(
            args.launch_kind,
            args.resume_session_id.as_deref(),
            args.worktree_name.as_deref(),
        )?;

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: args.rows.max(4),
                cols: args.cols.max(20),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("无法初始化伪终端：{e}"))?;

        let (cmd, shell_label, deferred_stdin) =
            build_platform_command(&cwd_path, agent_cmd.as_deref());

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("读取终端流失败：{e}"))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("获取终端输入流失败：{e}"))?;
        if self
            .pending
            .lock()
            .map_err(|_| "终端启动锁异常")?
            .get(&args.pane_id)
            != Some(&generation)
        {
            return Err("终端启动已取消".into());
        }
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("启动终端进程失败：{e}"))?;
        drop(pair.slave);

        let pid = child.process_id();
        let killer = child.clone_killer();

        if let Some(initial_line) = deferred_stdin {
            let _ = writer.write_all(initial_line.as_bytes());
            let _ = writer.flush();
        }

        // Dedicated per-pane writer: preserves input order, and blocking writes only ever
        // stall this thread. Dropping the entry drops the sender, which ends the thread.
        let (input_tx, input_rx) = mpsc::sync_channel::<Vec<u8>>(512);
        thread::spawn(move || {
            while let Ok(chunk) = input_rx.recv() {
                if writer.write_all(&chunk).is_err() || writer.flush().is_err() {
                    break;
                }
            }
        });

        let spawned_at_ms = Utc::now().timestamp_millis();

        // Zero-echo-lag reader + burst coalescer: small interactive outputs send immediately;
        // heavy TUI redraws coalesce up to 32 KiB per IPC message.
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(128);
        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let (drained, wait_output) = mpsc::channel();
        let output_channel = on_event.clone();
        thread::spawn(move || {
            const MAX_BATCH: usize = 32 * 1024;
            const BURST_THRESHOLD: usize = 4 * 1024;
            let mut utf8_carry: Vec<u8> = Vec::with_capacity(4);

            while let Ok(mut batch) = rx.recv() {
                while batch.len() < MAX_BATCH {
                    match rx.try_recv() {
                        Ok(more) => batch.extend_from_slice(&more),
                        Err(mpsc::TryRecvError::Empty) if batch.len() >= BURST_THRESHOLD => {
                            match rx.recv_timeout(Duration::from_millis(3)) {
                                Ok(more) => batch.extend_from_slice(&more),
                                Err(_) => break,
                            }
                        }
                        Err(_) => break,
                    }
                }

                // Decode UTF-8 directly in Rust so Tauri IPC serializes compact JSON strings
                // instead of 4x-bloated JSON integer arrays (`[27,91,...]`), while carrying
                // trailing 1..=3 byte incomplete multi-byte CJK sequences cleanly to the next chunk.
                let text = decode_utf8_streaming(&batch, &mut utf8_carry);
                if text.is_empty() {
                    continue;
                }

                if output_channel.send(PtyEvent::Output { text }).is_err() {
                    break;
                }
            }
            if !utf8_carry.is_empty() {
                let tail = String::from_utf8_lossy(&utf8_carry).into_owned();
                let _ = output_channel.send(PtyEvent::Output { text: tail });
            }
            let _ = drained.send(());
        });

        {
            let pending = self.pending.lock().map_err(|_| "终端启动锁异常")?;
            if pending.get(&args.pane_id) != Some(&generation) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("终端启动已取消".into());
            }
            let mut map = self.entries.lock().map_err(|_| "终端状态锁异常")?;
            map.insert(
                args.pane_id.clone(),
                PtyEntry {
                    generation,
                    master: pair.master,
                    input_tx,
                    killer,
                    pid,
                    cwd: effective_cwd.clone(),
                    spawned_at_ms,
                },
            );
        }
        let exit_channel = on_event;
        let entries_on_exit = Arc::clone(&self.entries);
        let pane_id_on_exit = args.pane_id.clone();
        thread::spawn(move || {
            let code = child.wait().ok().map(|s| s.exit_code());
            // Immediately release ConPTY HPCON / Unix master fd and kernel pipes on natural shell exit
            if let Ok(mut map) = entries_on_exit.lock() {
                if map
                    .get(&pane_id_on_exit)
                    .is_some_and(|e| e.generation == generation)
                {
                    map.remove(&pane_id_on_exit);
                }
            }
            // 正常退出先排空 UTF-8 尾部。继承输出句柄的进程不能无限期阻塞退出。
            let _ = wait_output.recv_timeout(Duration::from_secs(2));
            let _ = exit_channel.send(PtyEvent::Exit { code });
        });

        Ok(PtySpawnResult {
            pane_id: args.pane_id,
            shell_label,
            effective_cwd,
            cwd_fallback,
            pid,
            spawned_at_ms,
        })
    }

    pub fn write(&self, pane_id: &str, data: &str) -> Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let map = self.entries.lock().map_err(|_| "终端状态锁异常")?;
        let Some(entry) = map.get(pane_id) else {
            return Err("终端会话不存在或已关闭".into());
        };
        entry
            .input_tx
            .try_send(data.as_bytes().to_vec())
            .map_err(|e| match e {
                mpsc::TrySendError::Full(_) => "终端繁忙，未发送输入，请重试".into(),
                mpsc::TrySendError::Disconnected(_) => "终端输入通道已关闭".into(),
            })
    }

    pub fn resize(&self, pane_id: &str, cols: u16, rows: u16) -> Result<()> {
        let map = self.entries.lock().map_err(|_| "终端状态锁异常")?;
        if let Some(entry) = map.get(pane_id) {
            entry
                .master
                .resize(PtySize {
                    rows: rows.max(2),
                    cols: cols.max(10),
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| format!("终端尺寸调整失败：{e}"))?;
        }
        Ok(())
    }

    pub fn kill(&self, pane_id: &str) -> Result<()> {
        self.pending
            .lock()
            .map_err(|_| "终端启动锁异常")?
            .remove(pane_id);
        let removed = {
            let mut map = self.entries.lock().map_err(|_| "终端状态锁异常")?;
            map.remove(pane_id)
        };
        if let Some(mut entry) = removed {
            terminate_entry(&mut entry);
        }
        Ok(())
    }

    pub fn sync_cwd(&self, pane_id: &str, cwd: String) {
        let trimmed = cwd.trim();
        if trimmed.is_empty() || !Path::new(trimmed).is_dir() {
            return;
        }
        if let Ok(mut map) = self.entries.lock() {
            if let Some(entry) = map.get_mut(pane_id) {
                entry.cwd = trimmed.to_owned();
            }
        }
    }

    pub fn poll_cwd(&self, pane_id: &str) -> Option<String> {
        let (root_pid, generation) = {
            let map = self.entries.lock().ok()?;
            let entry = map.get(pane_id)?;
            (entry.pid?, entry.generation)
        };
        let target_pid = sysinfo::Pid::from_u32(root_pid);
        let mut system = sysinfo::System::new();
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&[target_pid]),
            true,
            sysinfo::ProcessRefreshKind::nothing().with_cwd(sysinfo::UpdateKind::Always),
        );
        let cwd = system
            .process(target_pid)?
            .cwd()?
            .to_string_lossy()
            .into_owned();
        if cwd.trim().is_empty() {
            return None;
        }
        if let Ok(mut map) = self.entries.lock() {
            if let Some(entry) = map.get_mut(pane_id).filter(|e| e.generation == generation) {
                entry.cwd = cwd.clone();
            }
        }
        Some(cwd)
    }

    pub fn kill_all(&self) {
        if let Ok(mut p) = self.pending.lock() {
            p.clear();
        }
        let drained: Vec<PtyEntry> = match self.entries.lock() {
            Ok(mut map) => map.drain().map(|(_, v)| v).collect(),
            Err(_) => return,
        };
        for mut entry in drained {
            terminate_entry(&mut entry);
        }
    }
}

fn terminate_entry(entry: &mut PtyEntry) {
    if let Some(root_pid) = entry.pid {
        let system = sysinfo::System::new_with_specifics(
            sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
        );
        for (child_pid, name) in collect_descendants(root_pid, &system).into_iter().rev() {
            if !is_ignored_helper_process(&name.to_lowercase()) {
                if let Some(proc_info) = system.process(sysinfo::Pid::from_u32(child_pid)) {
                    let _ = proc_info.kill();
                }
            }
        }
    }
    let _ = entry.killer.kill();
}
