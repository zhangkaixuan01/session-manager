use crate::model::{ConvertArgs, FileArgs, Preview, Provider, RenameArgs, Result, Session};
use crate::sessions;
use crate::{Backend, Shared};
use serde_json::Value;
use tauri::State;

async fn background<T: Send + 'static>(
    state: &State<'_, Shared>,
    task: impl FnOnce(&Backend) -> Result<T> + Send + 'static,
) -> Result<T> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || task(&backend))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
pub(crate) struct SessionList {
    sessions: Vec<Session>,
    issues: crate::storage::ScanIssues,
}

#[tauri::command]
pub(crate) async fn list_sessions(
    state: State<'_, Shared>,
    provider_id: Provider,
) -> Result<SessionList> {
    background(&state, move |b| {
        let mut issues = crate::storage::ScanIssues::default();
        let sessions = b.list_checked(provider_id, &mut issues);
        Ok(SessionList { sessions, issues })
    })
    .await
}

#[tauri::command]
pub(crate) async fn rename_session(state: State<'_, Shared>, args: RenameArgs) -> Result<Value> {
    background(&state, move |b| b.rename(args)).await
}

#[tauri::command]
pub(crate) async fn delete_session(
    state: State<'_, Shared>,
    args: FileArgs,
    confirmed: Option<String>,
) -> Result<Value> {
    background(&state, move |b| b.delete_checked(args, confirmed)).await
}

#[tauri::command]
pub(crate) async fn preview_session(
    state: State<'_, Shared>,
    args: FileArgs,
    latest_turn: Option<bool>,
) -> Result<Preview> {
    let roots = state.roots.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if latest_turn == Some(true) {
            args.read_latest_turn(&roots)
        } else {
            args.read_dialog(&roots, false)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn export_session(
    state: State<'_, Shared>,
    args: FileArgs,
) -> Result<Option<usize>> {
    use std::io::Write;
    let roots = state.roots.clone();
    let Some(target) = rfd::AsyncFileDialog::new()
        .set_title("导出对话到新文件")
        .set_file_name("conversation.md")
        .save_file()
        .await
    else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let preview = args.read_dialog(&roots, true)?;
        if let Some(reason) = preview.warning {
            return Err(format!("无法完整导出，{reason}"));
        }
        let path = target.path();
        let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("目录无效")?)
            .map_err(|e| e.to_string())?;
        for msg in &preview.messages {
            let role = if msg.role == "user" { "我" } else { "助手" };
            writeln!(file, "### {role}\n\n{}\n", msg.text).map_err(|e| e.to_string())?;
        }
        file.as_file().sync_all().map_err(|e| e.to_string())?;
        file.persist_noclobber(path)
            .map_err(|e| format!("导出失败，请选择新的文件名。{}", e.error))?;
        Ok(Some(preview.messages.len()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn search_session_contents(
    state: State<'_, Shared>,
    query: String,
    provider: Option<Provider>,
    scope: String,
    request_id: String,
) -> Result<sessions::SearchResults> {
    let roots = state.roots.clone();
    let token = sessions::start_search(&scope, request_id);
    tauri::async_runtime::spawn_blocking(move || {
        sessions::search_with_token(&roots, &query, provider, &scope, token)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn cancel_session_search(scope: String, request_id: String) {
    sessions::cancel_search(&scope, &request_id);
}

#[tauri::command]
pub(crate) async fn convert_session(state: State<'_, Shared>, args: ConvertArgs) -> Result<Value> {
    background(&state, move |backend| backend.convert(&args)).await
}
