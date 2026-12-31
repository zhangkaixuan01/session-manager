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
    pending: bool,
}

#[tauri::command]
pub(crate) async fn list_sessions(
    state: State<'_, Shared>,
    provider_id: Provider,
    quick: Option<bool>,
) -> Result<SessionList> {
    background(&state, move |b| {
        let mut issues = crate::storage::ScanIssues::default();
        let (sessions, pending) = if quick.unwrap_or(false) {
            b.list_initial(provider_id, &mut issues)
        } else {
            (b.list_checked(provider_id, &mut issues), false)
        };
        Ok(SessionList {
            sessions,
            issues,
            pending,
        })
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

// The single preview drawer owns this slot. Background Feishu readers and
// searches must never be superseded by navigation in the drawer.
static PREVIEW: std::sync::LazyLock<sessions::SearchSlot> =
    std::sync::LazyLock::new(Default::default);

#[tauri::command]
pub(crate) fn cancel_preview(request_id: String) {
    PREVIEW.cancel(&request_id);
}

#[tauri::command]
pub(crate) async fn preview_session(
    state: State<'_, Shared>,
    args: FileArgs,
    latest_turn: Option<bool>,
    page: Option<sessions::PageRequest>,
    request_id: Option<String>,
) -> Result<Preview> {
    let roots = state.roots.clone();
    let cancelled = request_id
        .filter(|_| page.is_some() && latest_turn != Some(true))
        .map(|id| PREVIEW.begin(id));
    tauri::async_runtime::spawn_blocking(move || {
        if latest_turn == Some(true) {
            args.read_latest_turn(&roots)
        } else if let Some(page) = page {
            args.read_page_checked(&roots, &page, &|| {
                if cancelled
                    .as_ref()
                    .is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed))
                {
                    Err("已取消预览".into())
                } else {
                    Ok(())
                }
            })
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
        let path = target.path();
        let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("目录无效")?)
            .map_err(|e| e.to_string())?;
        let mut output = std::io::BufWriter::new(file.as_file_mut());
        let count = sessions::write_transcript(&roots, &args, &mut output)?;
        output.flush().map_err(|e| e.to_string())?;
        drop(output);
        file.as_file().sync_all().map_err(|e| e.to_string())?;
        args.check_version(&roots.verify(args.provider_id, &args.source_path, None)?)?;
        file.persist_noclobber(path)
            .map_err(|e| format!("导出失败，请选择新的文件名。{}", e.error))?;
        Ok(Some(count))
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
