use session_manager::{pty::PtyManager, storage::normalize_dir_key};

#[test]
fn cancelling_a_launch_releases_the_reservation() {
    let manager = PtyManager::default();
    let first = manager.reserve("pane").unwrap();
    assert!(manager.reserve("pane").is_err());
    assert!(manager.inspect("pane").is_err());
    assert!(manager.has_any_busy().is_err());
    manager.kill("pane").unwrap();
    let second = manager.reserve("pane").unwrap();
    assert_ne!(first, second);
    manager.kill_all();
    assert!(!manager.has_any_busy().unwrap());
}

#[test]
fn roots_and_chinese_directories_are_not_lost() {
    assert!(!normalize_dir_key("/").is_empty());
    assert_eq!(normalize_dir_key("C:\\").len(), 3);
    assert_eq!(
        normalize_dir_key("\\\\server\\share\\"),
        "\\\\server\\share"
    );
    assert!(normalize_dir_key("/项目/").ends_with("项目"));
}

#[cfg(unix)]
#[test]
fn short_lived_shell_delivers_final_unicode_output_before_exit() {
    use session_manager::pty::{PtyLaunchKind, PtySpawnArgs};
    use std::{fs, os::unix::fs::PermissionsExt, sync::mpsc, time::Duration};
    use tauri::ipc::{Channel, InvokeResponseBody};
    let tmp = tempfile::tempdir().unwrap();
    let shell = tmp.path().join("test-shell");
    fs::write(&shell, "#!/bin/sh\nprintf '尾部消息'\n").unwrap();
    fs::set_permissions(&shell, fs::Permissions::from_mode(0o700)).unwrap();
    // This integration-test executable is isolated from the desktop and the user's login shell.
    std::env::set_var("SHELL", &shell);
    let manager = PtyManager::default();
    for _ in 0..8 {
        let (tx, rx) = mpsc::channel();
        let channel = Channel::new(move |event| {
            if let InvokeResponseBody::Json(data) = event {
                let _ = tx.send(data);
            }
            Ok(())
        });
        let generation = manager.reserve("a").unwrap();
        manager
            .spawn(
                PtySpawnArgs {
                    structured: false,
                    agent_only: false,
                    fork_session_id: None,
                    pane_id: "a".into(),
                    cwd: Some(tmp.path().to_string_lossy().to_string()),
                    launch_kind: PtyLaunchKind::Shell,
                    resume_session_id: None,
                    worktree_name: None,
                    cols: 80,
                    rows: 20,
                },
                channel,
                generation,
            )
            .unwrap();
        let mut text = String::new();
        loop {
            let msg: serde_json::Value =
                serde_json::from_str(&rx.recv_timeout(Duration::from_secs(5)).unwrap()).unwrap();
            if msg["type"] == "exit" {
                break;
            }
            text.push_str(msg["text"].as_str().unwrap());
        }
        assert_eq!(text, "尾部消息");
        assert!(!manager.inspect("a").unwrap().alive);
    }
}
