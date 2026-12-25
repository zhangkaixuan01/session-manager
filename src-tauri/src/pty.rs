use crate::{
    model::{Provider, Result},
    sessions,
    storage::{self, Roots},
};
use chrono::Utc;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    env,
    fs::{self, File},
    io::{BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, SystemTime},
};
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

fn validate_resume_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let parsed = Uuid::parse_str(trimmed).map_err(|_| "无效的会话恢复 ID")?;
    Ok(parsed.to_string())
}

fn validate_worktree_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.starts_with('-') {
        return Err("Worktree 名称应为 1–64 个字符，且不能以连字符开头".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("Worktree 名称仅允许字母、数字、点、下划线或连字符".into());
    }
    Ok(trimmed.to_owned())
}

fn validate_gemini_resume_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.starts_with('-')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("无效的 Gemini 会话恢复 ID".into());
    }
    Ok(trimmed.to_owned())
}

fn build_agent_command(
    kind: PtyLaunchKind,
    resume_id: Option<&str>,
    worktree_name: Option<&str>,
) -> Result<Option<String>> {
    match kind {
        PtyLaunchKind::Shell => Ok(None),
        PtyLaunchKind::Claude => {
            if let Some(id) = resume_id.filter(|s| !s.trim().is_empty()) {
                let valid = validate_resume_id(id)?;
                Ok(Some(format!("claude --resume {valid}")))
            } else {
                Ok(Some("claude".into()))
            }
        }
        PtyLaunchKind::ClaudeWorktree => {
            if let Some(name) = worktree_name.filter(|s| !s.trim().is_empty()) {
                let valid = validate_worktree_name(name)?;
                Ok(Some(format!("claude -w {valid}")))
            } else {
                Ok(Some("claude -w".into()))
            }
        }
        PtyLaunchKind::Codex => {
            if let Some(id) = resume_id.filter(|s| !s.trim().is_empty()) {
                let valid = validate_resume_id(id)?;
                Ok(Some(format!("codex resume {valid}")))
            } else {
                Ok(Some("codex".into()))
            }
        }
        PtyLaunchKind::Gemini => {
            if let Some(id) = resume_id.filter(|s| !s.trim().is_empty()) {
                let valid = validate_gemini_resume_id(id)?;
                Ok(Some(format!("gemini --resume {valid}")))
            } else {
                Ok(Some("gemini".into()))
            }
        }
    }
}

fn resolve_cwd(requested: Option<&str>) -> Result<(PathBuf, bool)> {
    if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if candidate.is_dir() {
            return Ok((candidate, false));
        }
        let home = dirs::home_dir().ok_or("找不到用户主目录")?;
        return Ok((home, true));
    }
    let home = dirs::home_dir().ok_or("找不到用户主目录")?;
    Ok((home, false))
}

#[cfg(windows)]
fn build_platform_command(
    cwd: &Path,
    agent_cmd: Option<&str>,
) -> (CommandBuilder, String, Option<String>) {
    let pwsh_in_path = env::var_os("PATH")
        .is_some_and(|paths| env::split_paths(&paths).any(|dir| dir.join("pwsh.exe").is_file()));
    let (program, label) = if pwsh_in_path {
        ("pwsh.exe", "pwsh")
    } else {
        ("powershell.exe", "powershell")
    };
    let utf8_init =
        "[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)";
    // Transparently wrap user's prompt (works in PowerShell 5.1, pwsh 7+, and Set-StrictMode -Version Latest) to emit Windows Terminal OSC 9;9 CWD updates and sync Win32 PEB CurrentDirectory on `cd`.
    let osc_cwd_hook = "$__smP=(Get-Item Function:\\prompt -ErrorAction SilentlyContinue).ScriptBlock;function global:prompt{try{if($PWD.Provider.Name -eq 'FileSystem'){[Environment]::CurrentDirectory=$PWD.ProviderPath;[Console]::Write(\"$([char]27)]9;9;$($PWD.ProviderPath)$([char]7)\")}}catch{};if($__smP){&$__smP}else{\"PS $($executionContext.SessionState.Path.CurrentLocation)$('>'*($nestedPromptLevel+1)) \"}}";
    let startup_script = match agent_cmd {
        Some(ac) => format!("{utf8_init}; {osc_cwd_hook}; {ac}"),
        None => format!("{utf8_init}; {osc_cwd_hook}"),
    };
    let mut cmd = CommandBuilder::new(program);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.args(["-NoLogo", "-NoExit", "-Command", &startup_script]);
    (cmd, label.to_owned(), None)
}

#[cfg(not(windows))]
fn build_platform_command(
    cwd: &Path,
    agent_cmd: Option<&str>,
) -> (CommandBuilder, String, Option<String>) {
    let candidates = [
        env::var("SHELL").ok(),
        Some("/bin/zsh".to_owned()),
        Some("/bin/bash".to_owned()),
        Some("/bin/sh".to_owned()),
    ];
    let program = candidates
        .into_iter()
        .flatten()
        .find(|p| Path::new(p).is_file())
        .unwrap_or_else(|| "/bin/sh".to_owned());
    let label = Path::new(&program)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("shell")
        .to_owned();

    let mut cmd = CommandBuilder::new(&program);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }

    let mut deferred_stdin = None;
    match agent_cmd {
        None => {
            cmd.arg("-l");
        }
        Some(ac) => {
            if label == "zsh" || label == "bash" {
                let escaped_prog = program.replace('\'', "'\\''");
                cmd.args(["-l", "-i", "-c", &format!("{ac}; exec '{escaped_prog}' -l")]);
            } else {
                cmd.arg("-l");
                deferred_stdin = Some(format!("{ac}\n"));
            }
        }
    }
    (cmd, label, deferred_stdin)
}

fn is_ignored_helper_process(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "conhost" | "conhost.exe" | "openconsole" | "openconsole.exe"
    )
}

/// Claude 会话文件固定位于 `projects/<编码后的目录>/<sid>.jsonl`：只逐个探测项目目录，
/// 避免每 3 秒递归遍历整个 projects 树（含子代理 / 工具结果等大量文件）。
fn find_claude_session_file(projects: &Path, sid: &str) -> Option<PathBuf> {
    let target_name = format!("{sid}.jsonl");
    fs::read_dir(projects)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path().join(&target_name))
        .find(|candidate| candidate.is_file())
}

fn collect_descendants(root_pid: u32, system: &sysinfo::System) -> Vec<(u32, String)> {
    let mut children_by_parent: HashMap<u32, Vec<(u32, String)>> = HashMap::new();
    for (pid, proc_info) in system.processes() {
        if let Some(parent) = proc_info.parent() {
            let name = proc_info.name().to_string_lossy().into_owned();
            children_by_parent
                .entry(parent.as_u32())
                .or_default()
                .push((pid.as_u32(), name));
        }
    }
    let mut queue = vec![root_pid];
    let mut visited = HashSet::new();
    visited.insert(root_pid);
    let mut out = Vec::new();
    while let Some(curr) = queue.pop() {
        if let Some(list) = children_by_parent.get(&curr) {
            for (child_pid, name) in list {
                if visited.insert(*child_pid) {
                    out.push((*child_pid, name.clone()));
                    queue.push(*child_pid);
                }
            }
        }
    }
    out
}

/// Streaming UTF-8 decoder that carries trailing 1..=3 byte incomplete multi-byte sequences
/// across PTY read chunks while replacing interior malformed byte sequences with U+FFFD.
fn decode_utf8_streaming(batch: &[u8], carry: &mut Vec<u8>) -> String {
    if carry.is_empty() {
        if let Ok(valid) = std::str::from_utf8(batch) {
            return valid.to_owned();
        }
    }

    let combined_storage: Vec<u8>;
    let mut input: &[u8] = if carry.is_empty() {
        batch
    } else {
        let mut buf = Vec::with_capacity(carry.len() + batch.len());
        buf.extend_from_slice(carry);
        carry.clear();
        buf.extend_from_slice(batch);
        combined_storage = buf;
        &combined_storage
    };

    let mut out = String::with_capacity(input.len());
    loop {
        match std::str::from_utf8(input) {
            Ok(valid) => {
                out.push_str(valid);
                break;
            }
            Err(err) => {
                let (valid, after_valid) = input.split_at(err.valid_up_to());
                if let Ok(valid_str) = std::str::from_utf8(valid) {
                    out.push_str(valid_str);
                }
                match err.error_len() {
                    Some(invalid_len) => {
                        out.push('\u{FFFD}');
                        input = &after_valid[invalid_len..];
                    }
                    None => {
                        carry.extend_from_slice(after_valid);
                        break;
                    }
                }
            }
        }
    }
    out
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

    pub fn inspect(&self, pane_id: &str) -> Result<PtyInspectResult> {
        if self
            .pending
            .lock()
            .map_err(|_| "终端启动锁异常")?
            .contains_key(pane_id)
        {
            return Err("终端仍在启动".into());
        }
        let pid = {
            let map = self.entries.lock().map_err(|_| "终端状态锁异常")?;
            map.get(pane_id)
                .map(|e| e.pid.ok_or("无法确认进程"))
                .transpose()?
        };
        let Some(root_pid) = pid else {
            return Ok(PtyInspectResult {
                alive: false,
                has_running_children: false,
                child_names: Vec::new(),
            });
        };
        let system = sysinfo::System::new_with_specifics(
            sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
        );
        let alive = system.process(sysinfo::Pid::from_u32(root_pid)).is_some();
        if !alive {
            return Err("无法确认终端进程状态".into());
        }
        let descendants = collect_descendants(root_pid, &system);
        let mut child_names = Vec::new();
        for (_, name) in descendants {
            if !is_ignored_helper_process(&name.to_lowercase()) && !child_names.contains(&name) {
                child_names.push(name);
            }
        }
        Ok(PtyInspectResult {
            alive: true,
            has_running_children: !child_names.is_empty(),
            child_names,
        })
    }

    pub fn has_any_busy(&self) -> Result<bool> {
        if !self
            .pending
            .lock()
            .map_err(|_| "终端启动锁异常")?
            .is_empty()
        {
            return Err("终端仍在启动".into());
        }
        let pids = self
            .entries
            .lock()
            .map_err(|_| "终端状态锁异常")?
            .values()
            .map(|e| e.pid.ok_or("无法确认进程"))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if pids.is_empty() {
            return Ok(false);
        }
        let system = sysinfo::System::new_with_specifics(
            sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
        );
        if pids
            .iter()
            .any(|pid| system.process(sysinfo::Pid::from_u32(*pid)).is_none())
        {
            return Err("无法确认终端进程状态".into());
        }
        Ok(pids.into_iter().any(|root_pid| {
            collect_descendants(root_pid, &system)
                .into_iter()
                .any(|(_, name)| !is_ignored_helper_process(&name.to_lowercase()))
        }))
    }

    pub fn detect_session(
        &self,
        pane_id: &str,
        roots: &Roots,
        claimed_ids: &[String],
    ) -> Option<DetectedSession> {
        let (root_pid, mut pane_cwd, spawned_at_ms, generation) = {
            let map = self.entries.lock().ok()?;
            let entry = map.get(pane_id)?;
            (
                entry.pid?,
                entry.cwd.clone(),
                entry.spawned_at_ms,
                entry.generation,
            )
        };
        // Lightweight tree snapshot (no global PEB cwd queries across unrelated OS processes),
        // then refresh cwd ONLY for root_pid and reuse `&system` for Claude PID lookup.
        let mut system = sysinfo::System::new_with_specifics(
            sysinfo::RefreshKind::nothing().with_processes(sysinfo::ProcessRefreshKind::nothing()),
        );
        let target_pid = sysinfo::Pid::from_u32(root_pid);
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&[target_pid]),
            false,
            sysinfo::ProcessRefreshKind::nothing().with_cwd(sysinfo::UpdateKind::Always),
        );
        if let Some(live_dir) = system
            .process(target_pid)
            .and_then(|p| p.cwd())
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|s| !s.trim().is_empty())
        {
            pane_cwd = live_dir.clone();
            if let Ok(mut map) = self.entries.lock() {
                if let Some(entry) = map.get_mut(pane_id).filter(|e| e.generation == generation) {
                    entry.cwd = live_dir;
                }
            }
        }
        let descendants = collect_descendants(root_pid, &system);
        if descendants.is_empty() {
            return None;
        }
        let claimed: HashSet<String> = claimed_ids.iter().map(|s| s.to_lowercase()).collect();

        // 1. Exact PID-tree match for Claude Code via ~/.claude/sessions/*.json (reusing &system)
        let claude_live = sessions::live_by_pid_with_system(roots, &system);
        for (child_pid, _) in &descendants {
            if let Some(sid) = claude_live.get(child_pid) {
                if claimed.contains(&format!("claude:{}", sid.to_lowercase())) {
                    continue;
                }
                let found_file = find_claude_session_file(&roots.claude.join("projects"), sid);
                if let Some(path) = found_file {
                    let saved_title =
                        sessions::resolve_saved_title(roots, Provider::Claude, sid, &path);
                    return Some(DetectedSession {
                        provider_id: Provider::Claude,
                        session_id: sid.clone(),
                        source_path: path.to_string_lossy().into_owned(),
                        title: saved_title,
                    });
                }
            }
        }

        // Refresh cmdline ONLY for this pane's own descendant PIDs (typically 1-2 processes)
        let desc_pids: Vec<sysinfo::Pid> = descendants
            .iter()
            .map(|(pid, _)| sysinfo::Pid::from_u32(*pid))
            .collect();
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&desc_pids),
            false,
            sysinfo::ProcessRefreshKind::nothing().with_cmd(sysinfo::UpdateKind::Always),
        );

        let mut explicit_gemini = false;
        let mut explicit_codex = false;
        let mut generic_node = false;
        for (child_pid, name) in &descendants {
            let lower = name.to_lowercase();
            let cmd_lower = system
                .process(sysinfo::Pid::from_u32(*child_pid))
                .map(|p| {
                    p.cmd()
                        .iter()
                        .map(|s| s.to_string_lossy())
                        .collect::<Vec<_>>()
                        .join(" ")
                        .to_ascii_lowercase()
                })
                .unwrap_or_default();
            if (lower.contains("gemini")
                || cmd_lower.contains("@google/gemini-cli")
                || cmd_lower.contains("@google\\gemini-cli")
                || cmd_lower.contains("gemini-cli"))
                && !cmd_lower.contains("gemini-api")
            {
                explicit_gemini = true;
            } else if lower.contains("codex") || cmd_lower.contains("codex") {
                explicit_codex = true;
            } else if lower.contains("node") || lower.contains("bun") {
                generic_node = true;
            }
        }

        let pane_cwd_key = storage::normalize_dir_key(&pane_cwd);
        // A newly launched CLI in a long-lived shell must not inherit a previous run's files.
        let child_start = desc_pids
            .iter()
            .filter_map(|pid| system.process(*pid))
            .filter_map(|p| {
                let name = p.name().to_string_lossy().to_ascii_lowercase();
                (name.contains("codex")
                    || name.contains("gemini")
                    || name.contains("node")
                    || name.contains("bun"))
                .then_some(p.start_time() as i64 * 1000)
            })
            .min()
            .unwrap_or_default();
        let min_time_ms = spawned_at_ms.max(child_start) - 3_000;

        // 2. Gemini CLI match when a gemini/node child process created a fresh session in this pane's cwd
        if explicit_gemini || (!explicit_codex && generic_node) {
            let mut resolver = crate::gemini::ProjectResolver::load(roots);
            let mut gemini_cwd_candidates: Vec<(i64, String, PathBuf)> = Vec::new();

            for p in crate::gemini::chat_files(&roots.gemini.join("tmp")) {
                let Ok(meta) = fs::metadata(&p) else {
                    continue;
                };
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                if modified_ms < min_time_ms {
                    continue;
                }
                let Ok(Some(conv)) = crate::gemini::read_header_meta(&p) else {
                    continue;
                };
                if claimed.contains(&format!("gemini:{}", conv.session_id.to_lowercase())) {
                    continue;
                }
                let created_ms = conv.start_time.unwrap_or(modified_ms);
                if created_ms >= min_time_ms {
                    let resolved_dir = resolver.resolve_for_file(
                        &p,
                        conv.cwd.as_deref(),
                        conv.project_hash.as_deref(),
                    );
                    let file_cwd_key =
                        storage::normalize_dir_key(resolved_dir.as_deref().unwrap_or_default());
                    if !file_cwd_key.is_empty() && file_cwd_key == pane_cwd_key {
                        gemini_cwd_candidates.push((created_ms, conv.session_id, p));
                    }
                }
            }
            if gemini_cwd_candidates.len() > 1 {
                return None;
            }
            let best_gemini = gemini_cwd_candidates.pop();
            if let Some((_, sid, path)) = best_gemini {
                let saved_title =
                    sessions::resolve_saved_title(roots, Provider::Gemini, &sid, &path);
                return Some(DetectedSession {
                    provider_id: Provider::Gemini,
                    session_id: sid,
                    source_path: path.to_string_lossy().into_owned(),
                    title: saved_title,
                });
            }
        }

        // 3. Codex match when a codex/node child process is active in this pane's cwd
        if !explicit_codex && (explicit_gemini || !generic_node) {
            return None;
        }
        let mut cwd_candidates: Vec<(i64, String, PathBuf)> = Vec::new();

        for p in sessions::recent_codex_files(roots) {
            let Ok(meta) = fs::metadata(&p) else {
                continue;
            };
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if modified_ms < min_time_ms {
                continue;
            }
            let Ok(head) = storage::head(&p, 15) else {
                continue;
            };
            for v in &head {
                if v["type"] == "session_meta" {
                    let payload = &v["payload"];
                    if payload["source"].get("subagent").is_some() {
                        break;
                    }
                    let Some(sid) = payload["id"]
                        .as_str()
                        .or_else(|| payload["session_id"].as_str())
                    else {
                        break;
                    };
                    if claimed.contains(&format!("codex:{}", sid.to_lowercase())) {
                        break;
                    }
                    let created_ms = storage::timestamp(&payload["timestamp"])
                        .or_else(|| storage::timestamp(&v["timestamp"]))
                        .unwrap_or(modified_ms);
                    if created_ms >= min_time_ms {
                        let file_cwd = payload["cwd"].as_str().unwrap_or_default();
                        if storage::normalize_dir_key(file_cwd) == pane_cwd_key {
                            cwd_candidates.push((created_ms, sid.to_owned(), p.clone()));
                        }
                    }
                    break;
                }
            }
        }
        if cwd_candidates.len() != 1 {
            return None;
        }
        let best = cwd_candidates.pop();
        if let Some((_, sid, path)) = best {
            let saved_title = sessions::resolve_saved_title(roots, Provider::Codex, &sid, &path);
            return Some(DetectedSession {
                provider_id: Provider::Codex,
                session_id: sid,
                source_path: path.to_string_lossy().into_owned(),
                title: saved_title,
            });
        }
        None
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

pub fn paste_temp_dir() -> PathBuf {
    env::temp_dir().join("session-manager")
}

pub fn cleanup_old_pastes() {
    let dir = paste_temp_dir();
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(24 * 60 * 60))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    for entry in entries.flatten() {
        let p = entry.path();
        let is_paste_png = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("paste-") && n.ends_with(".png"));
        if !is_paste_png {
            continue;
        }
        if let Ok(st) = entry.metadata() {
            if st.modified().is_ok_and(|m| m < cutoff) {
                let _ = fs::remove_file(p);
            }
        }
    }
}

pub fn save_rgba_png(width: u32, height: u32, rgba: &[u8]) -> Result<String> {
    if width == 0 || height == 0 || rgba.is_empty() {
        return Err("剪贴板中没有有效图像".into());
    }
    let dir = paste_temp_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建临时截图目录：{e}"))?;
    let path = dir.join(format!("paste-{}.png", Uuid::new_v4().simple()));
    let file = File::create(&path).map_err(|e| format!("无法创建临时截图：{e}"))?;
    let writer = BufWriter::new(file);
    let mut encoder = png::Encoder::new(writer, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut png_writer = encoder
        .write_header()
        .map_err(|e| format!("写入 PNG 头失败：{e}"))?;
    png_writer
        .write_image_data(rgba)
        .map_err(|e| format!("写入 PNG 图像失败：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::decode_utf8_streaming;

    #[test]
    fn decode_utf8_streaming_carries_split_cjk_and_emoji_across_chunks() {
        let sample = "PS D:\\codes> 你好世界 🚀 轻量分屏终端\r\n";
        let bytes = sample.as_bytes();

        for step in 1..=5 {
            let mut carry = Vec::new();
            let mut out = String::new();
            for chunk in bytes.chunks(step) {
                out.push_str(&decode_utf8_streaming(chunk, &mut carry));
            }
            assert!(carry.is_empty(), "step={step} left trailing carry");
            assert_eq!(out, sample, "step={step} mismatch");
        }
    }

    #[test]
    fn decode_utf8_streaming_handles_interior_invalid_byte_plus_trailing_split_cjk() {
        let cjk = "轻".as_bytes(); // 3 bytes: E8 BD BB
        let mut chunk1 = vec![b'A', 0xFF, b'B'];
        chunk1.extend_from_slice(&cjk[..2]);
        let chunk2 = &cjk[2..];

        let mut carry = Vec::new();
        let part1 = decode_utf8_streaming(&chunk1, &mut carry);
        assert_eq!(part1, "A\u{FFFD}B");
        assert_eq!(carry, &cjk[..2]);

        let part2 = decode_utf8_streaming(chunk2, &mut carry);
        assert_eq!(part2, "轻");
        assert!(carry.is_empty());
    }

    #[test]
    fn find_claude_session_file_checks_project_dirs_only() {
        let root = std::env::temp_dir().join(format!("sm-claude-find-{}", uuid::Uuid::new_v4()));
        let projects = root.join("projects");
        let project = projects.join("D--codes-demo");
        std::fs::create_dir_all(project.join("abc").join("subagents")).unwrap();
        std::fs::write(project.join("abc.jsonl"), "{}").unwrap();
        // 子代理目录里同名文件不应被误认为主会话
        std::fs::write(
            project.join("abc").join("subagents").join("deep.jsonl"),
            "{}",
        )
        .unwrap();

        assert_eq!(
            super::find_claude_session_file(&projects, "abc"),
            Some(project.join("abc.jsonl"))
        );
        assert_eq!(super::find_claude_session_file(&projects, "deep"), None);
        assert_eq!(
            super::find_claude_session_file(&root.join("missing"), "abc"),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
