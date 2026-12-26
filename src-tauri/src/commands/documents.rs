use crate::docs;
use crate::model::Result;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
pub(crate) async fn pick_directory(initial_dir: Option<String>) -> Result<Option<String>> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title("选择项目文件夹");
    if let Some(dir) = initial_dir.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(&dir);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }
    Ok(dialog
        .pick_folder()
        .await
        .map(|h| h.path().to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn pick_doc_files(initial_dir: Option<String>) -> Result<Vec<String>> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title("打开离线文档")
        .add_filter(
            "常见文档与配置",
            &[
                "md", "markdown", "txt", "json", "jsonl", "toml", "yaml", "yml", "ini", "cfg",
                "conf", "env", "log", "csv", "sql", "sh", "ps1", "py", "rs", "ts", "tsx", "js",
                "html", "css", "xml",
            ],
        )
        .add_filter("所有文件", &["*"]);
    if let Some(dir) = initial_dir.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(&dir);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }
    Ok(dialog
        .pick_files()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|h| h.path().to_string_lossy().into_owned())
        .collect())
}

#[tauri::command]
pub(crate) async fn pick_save_doc_file(
    initial_dir: Option<String>,
    suggested_name: Option<String>,
) -> Result<Option<String>> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title("保存文件")
        .add_filter("Markdown 文档 (*.md)", &["md"])
        .add_filter("纯文本 (*.txt)", &["txt"])
        .add_filter("所有文件", &["*"]);
    if let Some(dir) = initial_dir.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(&dir);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }
    if let Some(name) = suggested_name.filter(|s| !s.trim().is_empty()) {
        dialog = dialog.set_file_name(name);
    }
    Ok(dialog
        .save_file()
        .await
        .map(|h| h.path().to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn read_doc_file(path: String) -> Result<docs::DocFilePayload> {
    tauri::async_runtime::spawn_blocking(move || docs::read_doc(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn stat_doc_file(path: String) -> Result<docs::DocFileStat> {
    tauri::async_runtime::spawn_blocking(move || docs::stat_doc(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn write_doc_file(
    path: String,
    content: String,
    line_ending: Option<String>,
    has_bom: Option<bool>,
    expected_version: Option<String>,
    protected_paths: Vec<String>,
    export_only: Option<bool>,
) -> Result<docs::DocFileStat> {
    tauri::async_runtime::spawn_blocking(move || {
        if export_only == Some(true) {
            return docs::export_doc_copy(&path, &content, line_ending.as_deref(), has_bom);
        }
        docs::write_doc(
            &path,
            &content,
            line_ending.as_deref(),
            has_bom,
            expected_version.as_deref(),
            &protected_paths,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn list_project_docs(dir: String) -> Result<Vec<docs::ProjectDocEntry>> {
    tauri::async_runtime::spawn_blocking(move || docs::list_project_docs(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn resolve_doc_links(
    cwd: String,
    candidates: Vec<String>,
) -> Result<Vec<Option<String>>> {
    tauri::async_runtime::spawn_blocking(move || Ok(docs::resolve_doc_links(&cwd, &candidates)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn reveal_doc_in_folder(app: tauri::AppHandle, path: String) -> Result<()> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".into());
    }
    let target = Path::new(trimmed);
    if !target.exists() {
        return Err("文件不存在或尚未保存到磁盘".into());
    }
    app.opener()
        .reveal_item_in_dir(target)
        .map_err(|e| format!("无法在文件夹中定位：{e}"))
}

#[tauri::command]
pub(crate) async fn load_doc_workspace(app: tauri::AppHandle) -> Result<Option<Value>> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || docs::read_workspace(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn save_doc_workspace(app: tauri::AppHandle, workspace: Value) -> Result<()> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || docs::write_workspace(&dir, workspace))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn load_todos(app: tauri::AppHandle) -> Result<Option<Vec<docs::TodoEntry>>> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("获取本地数据目录失败：{e}"))?;
    tauri::async_runtime::spawn_blocking(move || docs::read_todos(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn save_todos(app: tauri::AppHandle, items: Vec<docs::TodoEntry>) -> Result<()> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("获取本地数据目录失败：{e}"))?;
    tauri::async_runtime::spawn_blocking(move || docs::write_todos(&dir, &items))
        .await
        .map_err(|e| e.to_string())?
}
