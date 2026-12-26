use session_manager::pty::{PtyLaunchKind, PtyManager, PtySpawnArgs};
use tauri::ipc::Channel;

fn args(kind: PtyLaunchKind, cwd: String) -> PtySpawnArgs {
    PtySpawnArgs {
        structured: false,
        agent_only: true,
        fork_session_id: None,
        pane_id: "remote".into(),
        cwd: Some(cwd),
        launch_kind: kind,
        resume_session_id: None,
        worktree_name: None,
        cols: 80,
        rows: 24,
    }
}

#[test]
fn remote_pane_rejects_shell_and_missing_project() {
    let temp = tempfile::tempdir().unwrap();
    let manager = PtyManager::default();
    for (kind, path) in [
        (PtyLaunchKind::Shell, temp.path().to_path_buf()),
        (PtyLaunchKind::Codex, temp.path().join("missing")),
    ] {
        let generation = manager.reserve("remote").unwrap();
        let result = manager.spawn(
            args(kind, path.to_string_lossy().to_string()),
            Channel::new(|_| Ok(())),
            generation,
        );
        assert!(result.unwrap_err().contains("飞书窗格"));
    }
}

#[cfg(unix)]
#[test]
fn remote_cli_exits_without_dropping_to_interactive_shell() {
    use std::{fs, os::unix::fs::PermissionsExt, sync::mpsc, time::Duration};
    use tauri::ipc::InvokeResponseBody;
    // In this isolated test executable, replace the login shell with a fixture
    // that checks its command line. No installed AI client is started.
    let temp = tempfile::tempdir().unwrap();
    let shell = temp.path().join("zsh");
    fs::write(
        &shell,
        "#!/bin/sh\n[ \"$4\" = 'claude --settings \"$SM_CLAUDE_SESSION_SETTINGS\"; exit $?' ] && [ -s \"$SM_CLAUDE_SESSION_SETTINGS\" ] || exit 71\nexit 0\n",
    )
    .unwrap();
    fs::set_permissions(&shell, fs::Permissions::from_mode(0o700)).unwrap();
    std::env::set_var("SHELL", shell);
    let manager = PtyManager::default();
    let generation = manager.reserve("remote").unwrap();
    let (tx, rx) = mpsc::channel();
    let channel = Channel::new(move |event| {
        if let InvokeResponseBody::Json(data) = event {
            let message: serde_json::Value = serde_json::from_str(&data).unwrap();
            if message["type"] == "exit" {
                let _ = tx.send(message["code"].as_u64());
            }
        }
        Ok(())
    });
    let pane = manager
        .spawn(
            args(
                PtyLaunchKind::Claude,
                temp.path().to_string_lossy().to_string(),
            ),
            channel,
            generation,
        )
        .unwrap();
    assert_eq!(pane.remote_generation, Some(generation.to_string()));
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Some(0));
    assert!(!manager.inspect("remote").unwrap().alive);
}
