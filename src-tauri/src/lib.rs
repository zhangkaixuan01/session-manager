pub mod convert;
pub mod db;
pub mod docs;
pub mod gemini;
pub mod model;
pub mod notify;
mod persistence;
pub mod pty;
pub mod sessions;
pub mod storage;
pub mod updater;

use model::{ConvertArgs, FileArgs, Preview, Provider, RenameArgs, Result, Session};
use pty::{DetectedSession, PtyEvent, PtyInspectResult, PtyManager, PtySpawnArgs, PtySpawnResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use updater::{PreparedUpdateInfo, UpdateManager, UpdateProgressEvent};

pub struct Backend {
    pub roots: storage::Roots,
    claude_cache: Mutex<sessions::Cache>,
    codex_cache: Mutex<sessions::Cache>,
    gemini_cache: Mutex<sessions::Cache>,
    overrides: Mutex<HashMap<String, db::PendingRename>>,
}

impl Backend {
    pub fn new(roots: storage::Roots) -> Self {
        Self {
            roots,
            claude_cache: Mutex::new(Default::default()),
            codex_cache: Mutex::new(Default::default()),
            gemini_cache: Mutex::new(Default::default()),
            overrides: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_cache_dir(roots: storage::Roots, cache_dir: &Path) -> Self {
        Self {
            roots,
            claude_cache: Mutex::new(sessions::Cache::with_disk_path(
                cache_dir.join("claude-scan-cache-v1.json"),
            )),
            codex_cache: Mutex::new(sessions::Cache::with_disk_path(
                cache_dir.join("codex-scan-cache-v1.json"),
            )),
            gemini_cache: Mutex::new(sessions::Cache::with_disk_path(
                cache_dir.join("gemini-scan-cache-v1.json"),
            )),
            overrides: Mutex::new(HashMap::new()),
        }
    }

    fn cache_for(&self, provider: Provider) -> &Mutex<sessions::Cache> {
        match provider {
            Provider::Claude => &self.claude_cache,
            Provider::Codex => &self.codex_cache,
            Provider::Gemini => &self.gemini_cache,
        }
    }

    fn known_other_project_dirs(&self) -> Vec<String> {
        let mut dirs = Vec::new();
        if let Ok(c) = self.claude_cache.lock() {
            dirs.extend(c.cached_project_dirs());
        }
        if let Ok(c) = self.codex_cache.lock() {
            dirs.extend(c.cached_project_dirs());
        }
        dirs
    }

    pub fn list(&self, provider: Provider) -> Vec<Session> {
        if provider == Provider::Codex {
            if let Ok(mut pending) = self.overrides.lock() {
                if !pending.is_empty() {
                    let latest = db::titles(&self.roots);
                    pending.retain(|id, request| {
                        if latest.get(id).is_some_and(|title| title != &request.title) {
                            return false;
                        }
                        request.apply(id, true);
                        !request.paths.is_empty()
                    });
                    if let Ok(mut cache) = self.codex_cache.lock() {
                        cache.invalidate_codex_titles();
                    }
                }
            }
        }
        let known_dirs = if provider == Provider::Gemini {
            self.known_other_project_dirs()
        } else {
            Vec::new()
        };

        let Ok(mut cache) = self.cache_for(provider).lock() else {
            return Vec::new();
        };
        sessions::scan_with_known_dirs(
            &self.roots,
            provider,
            &mut cache,
            &HashMap::new(),
            &known_dirs,
        )
    }

    pub fn rename(&self, args: RenameArgs) -> Result<Value> {
        let title = args.new_title.trim();
        if title.is_empty() || title.len() > 512 || title.chars().any(char::is_control) {
            return Err("标题应为 1–512 字节，不能包含换行或控制字符".into());
        }
        let path =
            self.roots
                .verify(args.provider_id, &args.source_path, Some(&args.session_id))?;
        let mut warnings = vec![];
        let mut updated = false;
        if args.provider_id == Provider::Claude {
            storage::append(
                &path,
                &json!({"type":"custom-title","customTitle":title,"sessionId":args.session_id}),
            )?;
            if sessions::live(&self.roots).contains(&args.session_id) {
                warnings.push(
                    "会话正在运行，CLI 后续保存可能覆盖标题；如被覆盖，可结束后再次重命名"
                        .to_owned(),
                );
            }
            if let Ok(mut c) = self.claude_cache.lock() {
                c.invalidate_path(&path);
                c.flush_to_disk();
            }
        } else if args.provider_id == Provider::Gemini {
            gemini::rename_file(&path, title)?;
            if sessions::live_gemini(&self.roots).contains(&args.session_id.to_lowercase()) {
                warnings.push(
                    "会话正在运行，CLI 后续保存可能覆盖标题；如被覆盖，可结束后再次重命名"
                        .to_owned(),
                );
            }
            if let Ok(mut c) = self.gemini_cache.lock() {
                c.invalidate_path(&path);
                c.flush_to_disk();
            }
            updated = true;
        } else {
            let mut pending = self.overrides.lock().map_err(|_| "标题同步状态异常")?;
            let timestamp = chrono::Utc::now().timestamp_millis();
            storage::append(
                &self.roots.codex.join("session_index.jsonl"),
                &json!({"id":args.session_id,"thread_name":title,"updated_at":storage::iso(Some(timestamp))}),
            )?;
            let mut request = db::PendingRename {
                title: title.into(),
                timestamp,
                paths: self
                    .roots
                    .db_paths()
                    .into_iter()
                    .filter(|p| p.exists())
                    .collect(),
            };
            updated = request.apply(&args.session_id, false);
            pending.remove(&args.session_id);
            if !request.paths.is_empty() {
                for p in &request.paths {
                    warnings.push(format!(
                        "标题索引已保存，数据库暂未同步，刷新时重试（{}）",
                        p.display()
                    ));
                }
                pending.insert(args.session_id, request);
            } else if !updated {
                warnings.push("已保存标题索引，数据库中尚无该会话".into());
            }
            if let Ok(mut c) = self.codex_cache.lock() {
                c.invalidate_codex_titles();
            }
        }
        Ok(json!({"ok":true,"warnings":warnings,"dbUpdated":updated}))
    }

    pub fn delete(&self, args: FileArgs) -> Result<Value> {
        self.delete_checked(args, None)
    }
    fn delete_checked(&self, args: FileArgs, confirmed: Option<String>) -> Result<Value> {
        // Deletion must see processes started within the shared snapshot's TTL.
        sessions::invalidate_process_snapshot();
        let path = self
            .roots
            .verify(args.provider_id, &args.source_path, None)?;
        let stem_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let gemini_header_sid = if args.provider_id == Provider::Gemini {
            gemini::read_header_session_id(&path).ok().flatten()
        } else {
            None
        };
        let is_live = match args.provider_id {
            Provider::Claude => sessions::live(&self.roots)
                .into_iter()
                .any(|id| stem_name == format!("{id}.jsonl")),
            Provider::Codex => sessions::live_codex(&self.roots).into_iter().any(|id| {
                let lower = stem_name.to_lowercase();
                lower.ends_with(&format!("-{id}.jsonl"))
                    || lower.ends_with(&format!("-{id}.jsonl.zst"))
            }),
            Provider::Gemini => {
                let live_ids = sessions::live_gemini(&self.roots);
                gemini_header_sid
                    .as_deref()
                    .is_some_and(|sid| live_ids.contains(&sid.to_lowercase()))
                    || live_ids
                        .iter()
                        .any(|id| gemini::filename_matches_session_id(&stem_name, id))
            }
        };
        if is_live {
            return Err("该会话正在运行中，请先退出对应 CLI 或关闭终端窗格后再删除".into());
        }

        let mut extra_candidates = Vec::new();
        match args.provider_id {
            Provider::Claude => extra_candidates.push(path.with_extension("")),
            Provider::Codex => {
                if path.extension().is_some_and(|x| x == "zst") {
                    extra_candidates.push(path.with_extension(""));
                } else {
                    extra_candidates.push(PathBuf::from(format!("{}.zst", path.display())));
                }
            }
            Provider::Gemini => {
                if path.extension().is_some_and(|x| x == "jsonl") {
                    extra_candidates.push(path.with_extension("json"));
                } else {
                    extra_candidates.push(PathBuf::from(format!("{}l", path.display())));
                }
                // Also collect any differently-timestamped legacy `.json` / `.jsonl` siblings in `chats/` sharing the same `sessionId`
                if let (Some(ref target_sid), Some(chats_dir)) = (&gemini_header_sid, path.parent())
                {
                    if let Ok(entries) = fs::read_dir(chats_dir) {
                        for entry in entries.flatten() {
                            let Ok(ft) = entry.file_type() else {
                                continue;
                            };
                            if ft.is_symlink() || !ft.is_file() {
                                continue;
                            }
                            let sibling = entry.path();
                            if sibling == path || extra_candidates.contains(&sibling) {
                                continue;
                            }
                            let sib_name = entry.file_name();
                            let sib_name_str = sib_name.to_string_lossy();
                            if gemini::filename_matches_session_id(&sib_name_str, target_sid)
                                && gemini::read_header_session_id(&sibling)
                                    .ok()
                                    .flatten()
                                    .as_deref()
                                    == Some(target_sid.as_str())
                            {
                                extra_candidates.push(sibling);
                            }
                        }
                    }
                }
            }
        }

        let mut paths = vec![path.clone()];
        let gemini_tmp_canon = (args.provider_id == Provider::Gemini)
            .then(|| fs::canonicalize(self.roots.gemini.join("tmp")).ok())
            .flatten();
        for extra in extra_candidates {
            if !extra.exists() {
                continue;
            }
            if fs::symlink_metadata(&extra)
                .map_err(|e| e.to_string())?
                .is_symlink()
            {
                return Err("关联文件是符号链接，请手动核对".into());
            }
            if args.provider_id == Provider::Gemini
                && (gemini_header_sid.is_none()
                    || gemini::read_header_session_id(&extra)? != gemini_header_sid)
            {
                return Err("关联文件会话标识不一致，请手动核对".into());
            }
            let resolved = fs::canonicalize(&extra).map_err(|e| e.to_string())?;
            let in_allowed_root = self
                .roots
                .session_roots(args.provider_id)
                .iter()
                .any(|r| fs::canonicalize(r).is_ok_and(|r| resolved.starts_with(r)));
            if !in_allowed_root {
                return Err("关联文件路径超出允许范围".into());
            }
            if args.provider_id == Provider::Gemini
                && !gemini_tmp_canon
                    .as_deref()
                    .is_some_and(|gt| gemini::is_valid_chat_file_layout(gt, &resolved))
            {
                return Err("关联文件路径不是受支持的 Gemini 会话文件".into());
            }
            if !paths.contains(&resolved) {
                paths.push(resolved);
            }
        }
        paths.sort();
        if paths
            .iter()
            .filter(|p| p.is_file())
            .any(|p| sessions::ambiguous_use(&self.roots, args.provider_id, p))
        {
            let mut revision = String::new();
            for p in &paths {
                let meta = fs::metadata(p).map_err(|e| e.to_string())?;
                revision.push_str(&format!("{:?}:{}:{:?};", p, meta.len(), meta.modified()));
            }
            if confirmed.as_deref() != Some(revision.as_str()) {
                return Ok(json!({"ok":false,"confirmation":revision,"paths":paths}));
            }
        }
        // Never fall back to permanent deletion if recycle-bin operations fail.
        trash::delete_all(&paths)
            .map_err(|e| format!("移入回收站失败（部分文件可能已移动），请刷新列表：{e}"))?;
        if let Ok(mut c) = self.cache_for(args.provider_id).lock() {
            for p in &paths {
                c.invalidate_path(p);
            }
            c.flush_to_disk();
        }
        Ok(json!({"ok":true,"extraTrashed":paths.len()-1}))
    }
}

type Shared = Arc<Backend>;
type SharedPty = Arc<PtyManager>;
type SharedUpdater = Arc<UpdateManager>;

fn default_theme_str() -> String {
    "dark".to_owned()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UiWindowState {
    #[serde(default = "default_theme_str")]
    theme: String,
    x: Option<i32>,
    y: Option<i32>,
    width: Option<u32>,
    height: Option<u32>,
    #[serde(default)]
    maximized: bool,
}

impl Default for UiWindowState {
    fn default() -> Self {
        Self {
            theme: default_theme_str(),
            x: None,
            y: None,
            width: None,
            height: None,
            maximized: false,
        }
    }
}

type SharedUiState = Arc<Mutex<(Option<PathBuf>, UiWindowState)>>;

fn load_ui_window_state(path: Option<&Path>) -> UiWindowState {
    let Some(p) = path else {
        return UiWindowState::default();
    };
    fs::read(p)
        .ok()
        .and_then(|b| serde_json::from_slice::<UiWindowState>(&b).ok())
        .unwrap_or_default()
}

fn flush_ui_window_state(shared: &SharedUiState) {
    let (target, snapshot) = match shared.lock() {
        Ok(guard) => (guard.0.clone(), guard.1.clone()),
        Err(_) => return,
    };
    let Some(path) = target else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(&snapshot) {
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, &bytes).is_ok() && fs::rename(&tmp, &path).is_err() {
            let _ = fs::write(&path, &bytes);
            let _ = fs::remove_file(&tmp);
        }
    }
}

fn apply_native_window_theme(window: &tauri::WebviewWindow, theme: &str) -> Result<()> {
    let (tauri_theme, bg) = match theme {
        "light" => (
            tauri::Theme::Light,
            tauri::webview::Color(255, 255, 255, 255),
        ),
        "dark" => (tauri::Theme::Dark, tauri::webview::Color(13, 14, 17, 255)),
        _ => return Err("无效主题".into()),
    };
    let _ = window.set_background_color(Some(bg));
    window
        .set_theme(Some(tauri_theme))
        .map_err(|e| e.to_string())
}

fn rect_visible_on_any_monitor(
    window: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    let wx1 = i64::from(x);
    let wy1 = i64::from(y);
    let wx2 = wx1 + i64::from(w);
    let wy2 = wy1 + i64::from(h);
    monitors.into_iter().any(|m| {
        let mx1 = i64::from(m.position().x);
        let my1 = i64::from(m.position().y);
        let mx2 = mx1 + i64::from(m.size().width);
        let my2 = my1 + i64::from(m.size().height);
        let overlap_w = wx2.min(mx2) - wx1.max(mx1);
        let overlap_h = wy2.min(my2) - wy1.max(my1);
        overlap_w >= 140 && overlap_h >= 90 && wy1 >= my1 - 24
    })
}

async fn background<T: Send + 'static>(
    state: &State<'_, Shared>,
    task: impl FnOnce(&Backend) -> Result<T> + Send + 'static,
) -> Result<T> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || task(&backend))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_sessions(state: State<'_, Shared>, provider_id: Provider) -> Result<Vec<Session>> {
    background(&state, move |b| Ok(b.list(provider_id))).await
}

#[tauri::command]
async fn rename_session(state: State<'_, Shared>, args: RenameArgs) -> Result<Value> {
    background(&state, move |b| b.rename(args)).await
}

#[tauri::command]
async fn delete_session(
    state: State<'_, Shared>,
    args: FileArgs,
    confirmed: Option<String>,
) -> Result<Value> {
    background(&state, move |b| b.delete_checked(args, confirmed)).await
}

#[tauri::command]
async fn preview_session(state: State<'_, Shared>, args: FileArgs) -> Result<Preview> {
    let roots = state.roots.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let p = roots.verify(args.provider_id, &args.source_path, None)?;
        sessions::preview(&p, args.provider_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn export_session(state: State<'_, Shared>, args: FileArgs) -> Result<Option<usize>> {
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
        let source = roots.verify(args.provider_id, &args.source_path, None)?;
        let preview = sessions::dialog(&source, args.provider_id, true)?;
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
async fn search_session_contents(
    state: State<'_, Shared>,
    query: String,
    provider: Option<Provider>,
    scope: String,
) -> Result<sessions::SearchResults> {
    let roots = state.roots.clone();
    tauri::async_runtime::spawn_blocking(move || {
        sessions::search_filtered(&roots, &query, provider, &scope)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn convert_session(state: State<'_, Shared>, args: ConvertArgs) -> Result<Value> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let known_dirs = backend.known_other_project_dirs();
        let result = convert::convert_with_known_dirs(&backend.roots, &args, &known_dirs)?;
        if let Ok(mut c) = backend.codex_cache.lock() {
            c.invalidate_codex_titles();
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pick_directory(initial_dir: Option<String>) -> Result<Option<String>> {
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
async fn pick_doc_files(initial_dir: Option<String>) -> Result<Vec<String>> {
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
async fn pick_save_doc_file(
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
async fn read_doc_file(path: String) -> Result<docs::DocFilePayload> {
    tauri::async_runtime::spawn_blocking(move || docs::read_doc(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn stat_doc_file(path: String) -> Result<docs::DocFileStat> {
    tauri::async_runtime::spawn_blocking(move || docs::stat_doc(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn write_doc_file(
    path: String,
    content: String,
    line_ending: Option<String>,
    has_bom: Option<bool>,
    expected_version: Option<String>,
    protected_paths: Vec<String>,
) -> Result<docs::DocFileStat> {
    tauri::async_runtime::spawn_blocking(move || {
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
async fn list_project_docs(dir: String) -> Result<Vec<docs::ProjectDocEntry>> {
    tauri::async_runtime::spawn_blocking(move || docs::list_project_docs(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn resolve_doc_links(cwd: String, candidates: Vec<String>) -> Result<Vec<Option<String>>> {
    tauri::async_runtime::spawn_blocking(move || Ok(docs::resolve_doc_links(&cwd, &candidates)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn reveal_doc_in_folder(app: tauri::AppHandle, path: String) -> Result<()> {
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
async fn load_doc_workspace(app: tauri::AppHandle) -> Result<Option<Value>> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || docs::read_workspace(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_doc_workspace(app: tauri::AppHandle, workspace: Value) -> Result<()> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || docs::write_workspace(&dir, workspace))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn load_todos(app: tauri::AppHandle) -> Result<Option<Vec<docs::TodoEntry>>> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("获取本地数据目录失败：{e}"))?;
    tauri::async_runtime::spawn_blocking(move || docs::read_todos(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_todos(app: tauri::AppHandle, items: Vec<docs::TodoEntry>) -> Result<()> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("获取本地数据目录失败：{e}"))?;
    tauri::async_runtime::spawn_blocking(move || docs::write_todos(&dir, &items))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_clipboard_image(app: tauri::AppHandle) -> Result<Option<String>> {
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
async fn pty_spawn(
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
fn pty_write(pty_state: State<'_, SharedPty>, pane_id: String, data: String) -> Result<()> {
    pty_state.write(&pane_id, &data)
}

#[tauri::command]
async fn resolve_git_branch(cwd: String) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = cwd.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        Ok(storage::resolve_git_branch(Path::new(trimmed)))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn pty_resize(
    pty_state: State<'_, SharedPty>,
    pane_id: String,
    cols: u16,
    rows: u16,
) -> Result<()> {
    pty_state.resize(&pane_id, cols, rows)
}

#[tauri::command]
async fn pty_kill(pty_state: State<'_, SharedPty>, pane_id: String) -> Result<()> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.kill(&pane_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pty_kill_all(pty_state: State<'_, SharedPty>) -> Result<()> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        manager.kill_all();
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn pty_sync_cwd(pty_state: State<'_, SharedPty>, pane_id: String, cwd: String) -> Result<()> {
    pty_state.sync_cwd(&pane_id, cwd);
    Ok(())
}

#[tauri::command]
async fn pty_poll_cwd(pty_state: State<'_, SharedPty>, pane_id: String) -> Result<Option<String>> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || Ok(manager.poll_cwd(&pane_id)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pty_inspect(pty_state: State<'_, SharedPty>, pane_id: String) -> Result<PtyInspectResult> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.inspect(&pane_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pty_has_any_busy(pty_state: State<'_, SharedPty>) -> Result<bool> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.has_any_busy())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pty_detect_session(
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
fn set_theme(
    window: tauri::WebviewWindow,
    ui_state: State<'_, SharedUiState>,
    theme: String,
) -> Result<()> {
    apply_native_window_theme(&window, &theme)?;
    let changed = if let Ok(mut guard) = ui_state.lock() {
        if guard.1.theme != theme {
            guard.1.theme = theme;
            true
        } else {
            false
        }
    } else {
        false
    };
    if changed {
        let shared = ui_state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || flush_ui_window_state(&shared));
    }
    Ok(())
}

#[tauri::command]
fn set_window_attention(
    window: tauri::WebviewWindow,
    title: String,
    request_attention: bool,
) -> Result<()> {
    let _ = window.set_title(&title);
    let attention = if request_attention {
        Some(tauri::UserAttentionType::Informational)
    } else {
        None
    };
    let _ = window.request_user_attention(attention);
    Ok(())
}

/// 系统通知（异步命令：WinRT / AppKit 调用不占用主线程）
#[tauri::command]
async fn notify_desktop(app: tauri::AppHandle, args: notify::DesktopNotifyArgs) -> Result<()> {
    notify::show(&app, args);
    Ok(())
}

pub fn release_url(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| {
        u.scheme() == "https"
            && u.host_str() == Some("github.com")
            && u.username().is_empty()
            && u.password().is_none()
            && u.port().is_none()
            && u.path()
                .starts_with("/zhangkaixuan01/session-manager/releases/")
    })
}

#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<()> {
    if !release_url(&url) {
        return Err("仅允许打开本项目的 GitHub Release 地址".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_web_link(app: tauri::AppHandle, url: String) -> Result<()> {
    let parsed = reqwest::Url::parse(&url).map_err(|_| String::from("无效的网页链接"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("仅允许在系统浏览器打开 http / https 网页链接".into());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// Pure-Rust (< 0.2ms, zero subprocess) binary installation detector across PATH & standard CLI bins.
fn detect_installed_providers() -> Value {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();

    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".claude").join("local"));
        dirs.push(home.join(".npm-global").join("bin"));
        dirs.push(home.join(".bun").join("bin"));
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
        dirs.push(home.join(".asdf").join("shims"));
        dirs.push(home.join(".local").join("share").join("mise").join("shims"));
        dirs.push(home.join(".local").join("share").join("pnpm"));
        dirs.push(
            home.join(".local")
                .join("share")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin"),
        );
        #[cfg(target_os = "windows")]
        {
            if let Some(appdata) = std::env::var_os("APPDATA") {
                let ad = PathBuf::from(appdata);
                dirs.push(ad.join("npm"));
                dirs.push(ad.join("fnm").join("aliases").join("default"));
            }
            if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
                let la = PathBuf::from(local_appdata);
                dirs.push(la.join("pnpm"));
                dirs.push(la.join("fnm").join("aliases").join("default"));
                dirs.push(la.join("Programs").join("claude"));
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            dirs.push(PathBuf::from("/opt/homebrew/bin"));
            dirs.push(PathBuf::from("/usr/local/bin"));
            dirs.push(home.join("Library").join("pnpm"));
            dirs.push(
                home.join("Library")
                    .join("Application Support")
                    .join("fnm")
                    .join("aliases")
                    .join("default")
                    .join("bin"),
            );
            let nvm_versions = home.join(".nvm").join("versions").join("node");
            if let Ok(entries) = fs::read_dir(&nvm_versions) {
                for entry in entries.flatten() {
                    let bin = entry.path().join("bin");
                    if bin.is_dir() {
                        dirs.push(bin);
                    }
                }
            }
        }
    }

    let has_cli = |cmd: &str| -> bool {
        #[cfg(target_os = "windows")]
        const EXTS: &[&str] = &[".exe", ".cmd", ".bat", ".ps1"];
        #[cfg(not(target_os = "windows"))]
        const EXTS: &[&str] = &[""];

        dirs.iter().any(|dir| {
            EXTS.iter().any(|ext| {
                let candidate = if ext.is_empty() {
                    dir.join(cmd)
                } else {
                    dir.join(format!("{cmd}{ext}"))
                };
                candidate.is_file()
            })
        })
    };

    json!({
        "claude": has_cli("claude"),
        "codex": has_cli("codex"),
        "gemini": has_cli("gemini"),
    })
}

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> Value {
    updater::signal_ready(&app.package_info().version.to_string());
    json!({
        "version": app.package_info().version.to_string(),
        "os": std::env::consts::OS,
        "homeDir": dirs::home_dir().map(|p| p.to_string_lossy().into_owned()),
        "installedProviders": detect_installed_providers(),
        "windowsBuildNumber": windows_build_number(),
    })
}

/// Windows build number (e.g. 26100) read by sysinfo from the registry, no subprocess.
fn windows_build_number() -> Option<u32> {
    if !cfg!(target_os = "windows") {
        return None;
    }
    sysinfo::System::kernel_version().and_then(|v| {
        v.split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse::<u32>().ok())
            .find(|n| *n >= 10_000)
    })
}

async fn fetch_release_via_redirect(current: &str) -> Result<(String, String, String)> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .user_agent(format!("session-manager/{current}"))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get("https://github.com/zhangkaixuan01/session-manager/releases/latest")
        .send()
        .await
        .map_err(|e| format!("无法连接 GitHub 检查更新：{e}"))?;
    if !resp.status().is_redirection() {
        return Err(format!("GitHub Release 页面返回 {}", resp.status()));
    }
    let loc = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .ok_or("未找到最新版本跳转地址")?;
    let base = reqwest::Url::parse("https://github.com").map_err(|e| e.to_string())?;
    let full_url = base.join(loc).map_err(|e| e.to_string())?.to_string();
    if !release_url(&full_url) {
        return Err("Release 跳转地址无效".into());
    }
    let raw_tag = full_url
        .rsplit("/releases/tag/")
        .next()
        .ok_or("无法解析最新 Release 版本号")?
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim_start_matches('v')
        .to_owned();
    if raw_tag.is_empty() {
        return Err("Release 版本号为空".into());
    }
    Ok((raw_tag, full_url, String::new()))
}

#[tauri::command]
async fn check_updates(app: tauri::AppHandle) -> Result<Value> {
    let current = app.package_info().version.to_string();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent(format!("session-manager/{current}"))
        .build()
        .map_err(|e| e.to_string())?;

    let api_attempt: Option<(String, String, String)> = match client
        .get("https://api.github.com/repos/zhangkaixuan01/session-manager/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(release) = resp.json::<Value>().await {
                let tag = release["tag_name"]
                    .as_str()
                    .map(|s| s.trim_start_matches('v').to_owned());
                let url = release["html_url"]
                    .as_str()
                    .filter(|u| release_url(u))
                    .map(str::to_owned);
                let notes: String = release["body"]
                    .as_str()
                    .unwrap_or_default()
                    .chars()
                    .take(4000)
                    .collect();
                match (tag, url) {
                    (Some(t), Some(u)) if !t.is_empty() => Some((t, u, notes)),
                    _ => None,
                }
            } else {
                None
            }
        }
        _ => None,
    };

    // 当共享代理出口触发 api.github.com 60次/小时 403 限流时，自动降级为无频控的 302 Location 解析
    let (tag, url, notes) = match api_attempt {
        Some(ok) => ok,
        None => fetch_release_via_redirect(&current).await?,
    };

    let latest = semver::Version::parse(&tag).map_err(|e| format!("版本号解析失败：{e}"))?;
    let installed = semver::Version::parse(&current).map_err(|e| e.to_string())?;
    Ok(json!({
        "currentVersion": current,
        "latestVersion": tag,
        "hasUpdate": latest > installed,
        "releaseUrl": url,
        "notes": notes,
        "installKind": updater::detect_install_kind(),
    }))
}

#[tauri::command]
async fn prepare_update(
    app: tauri::AppHandle,
    updater_state: State<'_, SharedUpdater>,
    version: String,
    on_progress: Channel<UpdateProgressEvent>,
) -> Result<PreparedUpdateInfo> {
    let current = app.package_info().version.to_string();
    updater_state
        .download_and_verify(&version, &current, on_progress)
        .await
}

#[tauri::command]
async fn apply_update(
    app: tauri::AppHandle,
    updater_state: State<'_, SharedUpdater>,
    pty_state: State<'_, SharedPty>,
    ui_state: State<'_, SharedUiState>,
    version: String,
) -> Result<Value> {
    let updater = updater_state.inner().clone();
    let should_exit =
        tauri::async_runtime::spawn_blocking(move || updater.launch_prepared_install(&version))
            .await
            .map_err(|e| e.to_string())??;

    if should_exit {
        flush_ui_window_state(ui_state.inner());
        docs::flush_todos_io_barrier();
        let pty = pty_state.inner().clone();
        let _ = tauri::async_runtime::spawn_blocking(move || pty.kill_all()).await;
        app.exit(0);
    }
    Ok(json!({ "exiting": should_exit }))
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let roots = storage::Roots::discover().map_err(std::io::Error::other)?;
            let local_data_dir = app.path().app_local_data_dir().ok();
            let backend = match &local_data_dir {
                Some(dir) => Backend::with_cache_dir(roots, dir),
                None => Backend::new(roots),
            };
            let ui_state_path = local_data_dir.map(|d| d.join("ui-state.json"));
            let initial_ui = load_ui_window_state(ui_state_path.as_deref());
            let shared_ui: SharedUiState =
                Arc::new(Mutex::new((ui_state_path, initial_ui.clone())));

            app.manage(Arc::new(backend));
            app.manage(Arc::new(PtyManager::default()));
            app.manage(Arc::new(UpdateManager::default()));
            app.manage(shared_ui.clone());

            if let Some(win) = app.get_webview_window("main") {
                let _ = apply_native_window_theme(&win, &initial_ui.theme);
                if let (Some(w), Some(h)) = (initial_ui.width, initial_ui.height) {
                    if (640..=16_384).contains(&w) && (420..=16_384).contains(&h) {
                        let _ = win.set_size(tauri::PhysicalSize::new(w, h));
                        if let (Some(x), Some(y)) = (initial_ui.x, initial_ui.y) {
                            if rect_visible_on_any_monitor(&win, x, y, w, h) {
                                let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
                            }
                        }
                    }
                }
                if initial_ui.maximized {
                    let _ = win.maximize();
                }
                // Synchronously guarantee main window visibility after applying saved theme & geometry
                let _ = win.show();
                let _ = win.set_focus();

                let win_for_events = win.clone();
                let ui_for_events = shared_ui.clone();
                win.on_window_event(move |event| match event {
                    tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                        if win_for_events.is_minimized().unwrap_or(false) {
                            return;
                        }
                        let is_max = win_for_events.is_maximized().unwrap_or(false);
                        if let Ok(mut guard) = ui_for_events.lock() {
                            guard.1.maximized = is_max;
                            if !is_max {
                                if let Ok(sz) = win_for_events.inner_size() {
                                    if sz.width >= 640 && sz.height >= 420 {
                                        guard.1.width = Some(sz.width);
                                        guard.1.height = Some(sz.height);
                                    }
                                }
                                if let Ok(pos) = win_for_events.outer_position() {
                                    // Guard against Windows -32000 minimized sentinel coordinates
                                    if pos.x > -25_000 && pos.y > -25_000 {
                                        guard.1.x = Some(pos.x);
                                        guard.1.y = Some(pos.y);
                                    }
                                }
                            }
                        }
                    }
                    tauri::WindowEvent::CloseRequested { .. } => {
                        flush_ui_window_state(&ui_for_events);
                    }
                    _ => {}
                });
            }

            let app_for_notify = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                notify::prepare(&app_for_notify);
                pty::cleanup_old_pastes();
                updater::cleanup_old_updates();
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_sessions,
            rename_session,
            delete_session,
            preview_session,
            search_session_contents,
            export_session,
            convert_session,
            pick_directory,
            pick_doc_files,
            pick_save_doc_file,
            read_doc_file,
            stat_doc_file,
            write_doc_file,
            load_doc_workspace,
            save_doc_workspace,
            list_project_docs,
            resolve_doc_links,
            reveal_doc_in_folder,
            load_todos,
            save_todos,
            save_clipboard_image,
            pty_spawn,
            pty_write,
            pty_resize,
            pty_kill,
            pty_kill_all,
            pty_sync_cwd,
            pty_poll_cwd,
            pty_inspect,
            pty_has_any_busy,
            pty_detect_session,
            resolve_git_branch,
            set_theme,
            set_window_attention,
            notify_desktop,
            open_external,
            open_web_link,
            app_info,
            check_updates,
            prepare_update,
            apply_update
        ])
        .build(tauri::generate_context!())
        .expect("无法构建 Session Manager");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            flush_ui_window_state(app_handle.state::<SharedUiState>().inner());
            docs::flush_todos_io_barrier();
            app_handle.state::<SharedPty>().kill_all();
        }
    });
}
