//! Feishu-created Codex and Gemini panes speak the native app-server / ACP
//! protocol over private stdio. They never accept terminal keystrokes.
mod prompt;
mod protocol;
use super::{
    claude_hook::{Control, Turn},
    *,
};
use crate::storage::Roots;
use protocol::Session;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

const MISSING: &str = "未检测到 CLI，请检查安装位置和版本。";

// Constructed by the backend from validated bytes, never deserialized from IPC.
pub(crate) struct InlineImage {
    pub mime: &'static str,
    pub data: String,
}

pub(super) struct Agent {
    provider: Provider,
    state: Arc<Mutex<Session>>,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Local {
    Send { text: String },
    Control { action: Control },
}

fn command(provider: Provider) -> Result<Command> {
    let (name, arg) = match provider {
        Provider::Codex => ("codex", "app-server"),
        Provider::Gemini => ("gemini", "--acp"),
        _ => return Err(MISSING.into()),
    };
    let path = crate::cli::find(name).ok_or(MISSING)?;
    #[cfg(windows)]
    let mut cmd = if path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ps1"))
    {
        let mut c = Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-File"])
            .arg(&path);
        c
    } else {
        Command::new(&path)
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(not(windows))]
    let mut cmd = Command::new(&path);
    // npm shims use /usr/bin/env node. Do not rely on Finder inheriting nvm.
    if let Some(path) = crate::cli::runtime_path(&path) {
        cmd.env("PATH", path);
    }
    cmd.arg(arg);
    if provider == Provider::Codex {
        // Enable questions for the lifetime of this stdio client only. This
        // leaves the configured approval policy, sandbox and hook trust intact.
        cmd.args(["-c", "features.default_mode_request_user_input=true"]);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    Ok(cmd)
}

impl Agent {
    fn session(&self) -> Result<std::sync::MutexGuard<'_, Session>> {
        self.state.lock().map_err(|_| "会话不可用".into())
    }
    pub(super) fn control(&self, link: Option<&str>, action: Control) -> Result<Receipt> {
        self.session()?.control(link, action)
    }
}

fn write_packets(
    mut input: impl Write,
    rx: mpsc::Receiver<Value>,
    state: std::sync::Weak<Mutex<Session>>,
) {
    while let Ok(packet) = rx.recv() {
        if writeln!(input, "{packet}")
            .and_then(|_| input.flush())
            .is_err()
        {
            // Stop accepting input before reporting failure. Keep the child
            // visible until its actual exit, and never retry a partial write.
            drop(rx);
            if let Some(active) = state.upgrade() {
                if let Ok(mut session) = active.lock() {
                    session.writer_failed();
                }
            }
            break;
        }
    }
}

fn read_loop(
    stdout: std::process::ChildStdout,
    state: &std::sync::Weak<Mutex<Session>>,
) -> Result<()> {
    const MAX: u64 = 16 * 1024 * 1024;
    let mut input = BufReader::new(stdout);
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take(MAX + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| "CLI 已断开")?;
        if n == 0 {
            return Ok(());
        }
        if n as u64 > MAX {
            return Err("CLI 返回的数据超过安全上限。".into());
        }
        // Some npm shims print a banner before the initial JSON-RPC response.
        let Ok(value) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let Some(active) = state.upgrade() else { break };
        active.lock().map_err(|_| "会话不可用")?.read(value)?;
    }
    Ok(())
}

impl PtyManager {
    pub(super) fn start_agent(
        &self,
        args: PtySpawnArgs,
        cwd: String,
        ui: Channel<PtyEvent>,
        generation: Uuid,
    ) -> Result<PtySpawnResult> {
        let provider = match args.launch_kind {
            PtyLaunchKind::Codex => Provider::Codex,
            PtyLaunchKind::Gemini => Provider::Gemini,
            _ => return Err("仅支持 Codex 和 Gemini 的协议会话".into()),
        };
        let (tx, rx) = mpsc::sync_channel(32);
        let fork = args.fork_session_id.is_some();
        let session = Session::new(
            provider,
            cwd.clone(),
            args.fork_session_id.or(args.resume_session_id),
            fork,
            tx,
            ui.clone(),
        )?;
        let state = Arc::new(Mutex::new(session));
        let mut child = command(provider)?
            .current_dir(&cwd)
            .spawn()
            .map_err(|_| MISSING)?;
        let pid = Some(child.id());
        let input = child.stdin.take().expect("piped");
        let output = child.stdout.take().expect("piped");
        let id = args.pane_id;
        let spawned_at_ms = Utc::now().timestamp_millis();
        {
            let pending = self.pending.lock().map_err(|_| "终端启动锁异常")?;
            if pending.get(&id) != Some(&generation) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("已取消启动".into());
            }
            self.entries.lock().map_err(|_| "终端状态锁异常")?.insert(
                id.clone(),
                PtyEntry {
                    io: Endpoint::Agent(Agent {
                        provider,
                        state: state.clone(),
                    }),
                    remote_dir: Some(cwd.clone()),
                    generation,
                    pid,
                    cwd: cwd.clone(),
                    spawned_at_ms,
                    killer: child.clone_killer(),
                },
            );
        }
        let writer_state = Arc::downgrade(&state);
        thread::spawn(move || write_packets(input, rx, writer_state));
        let state = Arc::downgrade(&state);
        let entries = self.entries.clone();
        let pane_id = id.clone();
        let watchdog = Arc::downgrade(&entries);
        let watch_id = id.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(90)).await;
            let Some(entries) = watchdog.upgrade() else {
                return;
            };
            let expired = {
                let Ok(mut map) = entries.lock() else { return };
                if map
                    .get(&watch_id)
                    .is_some_and(|e| e.generation == generation && identity(e).is_none())
                {
                    map.remove(&watch_id)
                } else {
                    None
                }
            };
            if let Some(mut entry) = expired {
                tauri::async_runtime::spawn_blocking(move || terminate_entry(&mut entry));
            }
        });
        thread::spawn(move || {
            let result = read_loop(output, &state);
            if let Err(message) = result {
                let _ = ui.send(PtyEvent::Agent {
                    event: json!({"kind":"error","message":message}),
                });
            }
            if let Ok(mut map) = entries.lock() {
                if map
                    .get(&pane_id)
                    .is_some_and(|e| e.generation == generation)
                {
                    map.remove(&pane_id);
                }
            }
            let _ = child.kill();
            let code = child.wait().ok().and_then(|s| s.code()).map(|c| c as u32);
            let _ = ui.send(PtyEvent::Exit { code });
        });
        Ok(PtySpawnResult {
            remote_generation: Some(generation.to_string()),
            remote_prompts: true,
            pane_id: id,
            shell_label: "AI".into(),
            effective_cwd: cwd,
            cwd_fallback: false,
            pid,
            spawned_at_ms,
        })
    }
    pub(crate) fn send_agent(
        &self,
        pane_id: &str,
        generation: &str,
        projects: &[String],
        text: &str,
        image: Option<InlineImage>,
        turn: Turn,
    ) -> Result<()> {
        if !valid_remote_text(text) {
            return Err("只支持普通任务文本".into());
        }
        self.with_remote(pane_id, generation, projects, |entry| match &entry.io {
            Endpoint::Agent(a) => a.session()?.submit(text, image, Some(turn)),
            Endpoint::Terminal(_) => Err("此窗格不是协议会话".into()),
        })
    }
    pub(crate) async fn local(&self, id: &str, generation: &str, action: Local) -> Result<()> {
        self.prepare_local(id, generation, action)?.wait().await
    }

    fn prepare_local(&self, id: &str, generation: &str, action: Local) -> Result<Receipt> {
        let entries = self.entries.lock().map_err(|_| "终端状态锁异常")?;
        self.note_input()?;
        let Some(Endpoint::Agent(a)) = entries
            .get(id)
            .filter(|e| e.generation.to_string() == generation)
            .map(|e| &e.io)
        else {
            return Err("窗格已变化".into());
        };
        match action {
            Local::Send { text } if valid_remote_text(&text) => a
                .session()?
                .submit(&text, None, None)
                .map(|_| Receipt::Ready),
            Local::Control { action } => a.control(None, action),
            _ => Err("请填写 8 KB 以内的普通消息".into()),
        }
    }
}

pub(super) fn binding(
    provider: Provider,
    id: String,
    cwd: &str,
    roots: &Roots,
) -> Option<DetectedSession> {
    let paths = match provider {
        Provider::Codex => crate::sessions::recent_codex_files(roots),
        Provider::Gemini => crate::gemini::chat_files(&roots.gemini.join("tmp")),
        _ => return None,
    };
    let path = paths.into_iter().find(|p| {
        let name = p.file_name().unwrap_or_default().to_string_lossy();
        let matches = match provider {
            Provider::Codex => name.contains(&id),
            _ => crate::gemini::filename_matches_session_id(&name, &id),
        };
        if !matches
            || roots
                .verify(provider, &p.to_string_lossy(), Some(&id))
                .is_err()
        {
            return false;
        }
        // A filename can appear before its header is flushed. Keep the
        // protocol identity but don't enable file actions until the history
        // and project resolve to this pane.
        let project = match provider {
            Provider::Codex => crate::storage::head(p, 40).ok().and_then(|rows| {
                rows.iter().find_map(|row| {
                    let meta = &row["payload"];
                    if row["type"] != "session_meta"
                        || meta["id"].as_str().or(meta["session_id"].as_str())? != id
                    {
                        return None;
                    }
                    meta["cwd"].as_str().map(str::to_owned)
                })
            }),
            Provider::Gemini => {
                crate::gemini::read_header_meta(p)
                    .ok()
                    .flatten()
                    .and_then(|meta| {
                        crate::gemini::ProjectResolver::load(roots).resolve_for_file(
                            p,
                            meta.cwd.as_deref(),
                            meta.project_hash.as_deref(),
                        )
                    })
            }
            _ => None,
        };
        project.is_some_and(|dir| dir == cwd || same_file::is_same_file(dir, cwd).unwrap_or(false))
    })?;
    Some(DetectedSession {
        provider_id: provider,
        session_id: id,
        source_path: path.to_string_lossy().into_owned(),
        title: None,
    })
}

pub(super) fn identity(entry: &PtyEntry) -> Option<(Provider, String)> {
    let Endpoint::Agent(a) = &entry.io else {
        return None;
    };
    Some((a.provider, a.session().ok()?.id.clone()?))
}

#[cfg(test)]
mod tests;
