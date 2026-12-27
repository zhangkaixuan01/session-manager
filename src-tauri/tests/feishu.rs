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
    // Only the isolated test process sees this PATH and shell. Refuse to run
    // the startup script unless it names the fixture and exits with its code.
    let temp = tempfile::tempdir().unwrap();
    let bin = temp.path().join("fake CLI's bin");
    fs::create_dir(&bin).unwrap();
    let shell = bin.join("zsh");
    let cli = bin.join("claude");
    fs::write(
        &cli,
        r#"#!/bin/sh
[ "$1" = "--settings" ] && [ "$2" = "$SM_CLAUDE_SESSION_SETTINGS" ] && [ -s "$2" ] || exit 72
exit 37
"#,
    )
    .unwrap();
    fs::write(
        &shell,
        r#"#!/bin/sh
[ "$SM_CLI_EXECUTABLE" = "${0%/*}/claude" ] || exit 70
[ "$4" = 'PATH="$SM_CLI_PATH:$PATH" "$SM_CLI_EXECUTABLE" --settings "$SM_CLAUDE_SESSION_SETTINGS"; exit $?' ] || exit 71
exec /bin/sh -c "$4"
"#,
    )
    .unwrap();
    fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&shell, fs::Permissions::from_mode(0o700)).unwrap();
    std::env::set_var("PATH", &bin);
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
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Some(37));
    assert!(!manager.inspect("remote").unwrap().alive);
}
