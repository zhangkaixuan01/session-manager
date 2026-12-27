use crate::model::Result;
use crate::pty::{DetectedSession, PtyEvent, PtyInspectResult, PtySpawnArgs, PtySpawnResult};
use crate::{pty, storage};
use crate::{Shared, SharedPty};
use std::path::Path;
use tauri::ipc::Channel;
use tauri::State;
use tauri_plugin_clipboard_manager::ClipboardExt;

#[tauri::command]
pub(crate) async fn save_clipboard_image(app: tauri::AppHandle) -> Result<Option<String>> {
    let (width, height, rgba) = match app.clipboard().read_image() {
        Ok(img) => (img.width(), img.height(), img.rgba().to_vec()),
        Err(_) => return Ok(None),
    };
    let saved =
        tauri::async_runtime::spawn_blocking(move || pty::save_rgba_png(width, height, &rgba))
            .await
            .map_err(|e| e.to_string())??;
    Ok(Some(saved))
}

#[tauri::command]
pub(crate) async fn pty_spawn(
    pty_state: State<'_, SharedPty>,
    args: PtySpawnArgs,
    on_event: Channel<PtyEvent>,
) -> Result<PtySpawnResult> {
    let manager = pty_state.inner().clone();
    let generation = manager.reserve(&args.pane_id)?;
    tauri::async_runtime::spawn_blocking(move || manager.spawn(args, on_event, generation))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn pty_write(
    pty_state: State<'_, SharedPty>,
    pane_id: String,
    data: String,
) -> Result<()> {
    pty_state.write(&pane_id, &data)
}

#[tauri::command]
pub(crate) async fn resolve_git_branch(cwd: String) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        if cwd.trim().is_empty() {
            return Ok(None);
        }
        Ok(storage::resolve_git_branch(Path::new(&cwd)))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn pty_resize(
    pty_state: State<'_, SharedPty>,
    pane_id: String,
    cols: u16,
    rows: u16,
) -> Result<()> {
    pty_state.resize(&pane_id, cols, rows)
}

#[tauri::command]
pub(crate) async fn pty_kill(pty_state: State<'_, SharedPty>, pane_id: String) -> Result<()> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.kill(&pane_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn pty_kill_all(pty_state: State<'_, SharedPty>) -> Result<()> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        manager.kill_all();
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn pty_sync_cwd(
    pty_state: State<'_, SharedPty>,
    pane_id: String,
    cwd: String,
) -> Result<()> {
    pty_state.sync_cwd(&pane_id, cwd);
    Ok(())
}

#[tauri::command]
pub(crate) async fn pty_poll_cwd(
    pty_state: State<'_, SharedPty>,
    pane_id: String,
) -> Result<Option<String>> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || Ok(manager.poll_cwd(&pane_id)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn pty_inspect(
    pty_state: State<'_, SharedPty>,
    pane_id: String,
) -> Result<PtyInspectResult> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.inspect(&pane_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn pty_cancel_exit(pty_state: State<'_, SharedPty>) -> Result<u64> {
    pty_state.cancel_exit()
}

#[tauri::command]
pub(crate) async fn pty_begin_exit(
    pty_state: State<'_, SharedPty>,
    revision: u64,
    confirmed: bool,
) -> Result<bool> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.begin_exit(revision, confirmed))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn pty_exit_status(pty_state: State<'_, SharedPty>) -> Result<pty::ExitStatus> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.exit_status())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn pty_detect_session(
    state: State<'_, Shared>,
    pty_state: State<'_, SharedPty>,
    pane_id: String,
    claimed_ids: Vec<String>,
) -> Result<Option<DetectedSession>> {
    let roots = state.roots.clone();
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        Ok(manager.detect_session(&pane_id, &roots, &claimed_ids))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_local(
    pty_state: State<'_, SharedPty>,
    pane_id: String,
    generation: String,
    action: crate::pty::agent::Local,
) -> Result<()> {
    pty_state.local(&pane_id, &generation, action).await
}
