pub mod convert;
pub mod db;
pub mod model;
pub mod pty;
pub mod sessions;
pub mod storage;

use model::{ConvertArgs, FileArgs, Preview, Provider, RenameArgs, Result, Session};
use pty::{DetectedSession, PtyEvent, PtyInspectResult, PtyManager, PtySpawnArgs, PtySpawnResult};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

pub struct Backend {
    pub roots: storage::Roots,
    pub cache: sessions::Cache,
    pub overrides: HashMap<String, (String, bool)>,
}

impl Backend {
    pub fn new(roots: storage::Roots) -> Self {
        Self {
            roots,
            cache: Default::default(),
            overrides: HashMap::new(),
        }
    }

    pub fn list(&mut self, provider: Provider) -> Vec<Session> {
        if provider == Provider::Codex {
            let mut retried = false;
            for (id, (title, pending)) in &mut self.overrides {
                if *pending && db::rename(&self.roots, id, title) {
                    *pending = false;
                    retried = true;
                }
            }
            if retried {
                self.cache.invalidate_codex_titles();
            }
        }
        sessions::scan(&self.roots, provider, &mut self.cache, &self.overrides)
    }

    pub fn rename(&mut self, args: RenameArgs) -> Result<Value> {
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
            self.cache.invalidate_path(&path);
        } else {
            storage::append(
                &self.roots.codex.join("session_index.jsonl"),
                &json!({"id":args.session_id,"thread_name":title,"updated_at":storage::iso(None)}),
            )?;
            updated = db::rename(&self.roots, &args.session_id, title);
            self.overrides
                .insert(args.session_id, (title.into(), !updated));
            if !updated {
                warnings.push("标题索引已保存，数据库暂未更新；刷新列表时会重试".into());
            }
            self.cache.invalidate_codex_titles();
        }
        Ok(json!({"ok":true,"warnings":warnings,"dbUpdated":updated}))
    }

    pub fn delete(&mut self, args: FileArgs) -> Result<Value> {
        let path = self
            .roots
            .verify(args.provider_id, &args.source_path, None)?;
        let stem_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let is_live = if args.provider_id == Provider::Claude {
            sessions::live(&self.roots)
                .into_iter()
                .any(|id| stem_name == format!("{id}.jsonl"))
        } else {
            sessions::live_codex(&self.roots).into_iter().any(|id| {
                let lower = stem_name.to_lowercase();
                lower.ends_with(&format!("-{id}.jsonl"))
                    || lower.ends_with(&format!("-{id}.jsonl.zst"))
            })
        };
        if is_live {
            return Err("该会话正在运行中，请先退出对应 CLI 或关闭终端窗格后再删除".into());
        }

        let extra = if args.provider_id == Provider::Claude
            || path.extension().is_some_and(|x| x == "zst")
        {
            path.with_extension("")
        } else {
            PathBuf::from(format!("{}.zst", path.display()))
        };
        let mut paths = vec![path.clone()];
        if extra.exists() {
            let resolved = fs::canonicalize(&extra).map_err(|e| e.to_string())?;
            if !self
                .roots
                .session_roots(args.provider_id)
                .iter()
                .any(|r| fs::canonicalize(r).is_ok_and(|r| resolved.starts_with(r)))
            {
                return Err("关联文件路径超出允许范围".into());
            }
            paths.push(extra);
        }
        // Never fall back to permanent deletion if recycle-bin operations fail.
        trash::delete_all(&paths)
            .map_err(|e| format!("移入回收站失败（部分文件可能已移动），请刷新列表：{e}"))?;
        self.cache.invalidate_path(&path);
        Ok(json!({"ok":true,"extraTrashed":paths.len()-1}))
    }
}

type Shared = Arc<Mutex<Backend>>;
type SharedPty = Arc<PtyManager>;

fn clone_roots(state: &State<'_, Shared>) -> Result<storage::Roots> {
    let guard = state.lock().map_err(|_| "后台状态异常")?;
    Ok(guard.roots.clone())
}

async fn background<T: Send + 'static>(
    state: &State<'_, Shared>,
    task: impl FnOnce(&mut Backend) -> Result<T> + Send + 'static,
) -> Result<T> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut b = state.lock().map_err(|_| "后台状态异常")?;
        task(&mut b)
    })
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
async fn delete_session(state: State<'_, Shared>, args: FileArgs) -> Result<Value> {
    background(&state, move |b| b.delete(args)).await
}

#[tauri::command]
async fn preview_session(state: State<'_, Shared>, args: FileArgs) -> Result<Preview> {
    let roots = clone_roots(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = roots.verify(args.provider_id, &args.source_path, None)?;
        sessions::preview(&p, args.provider_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn search_session_contents(
    state: State<'_, Shared>,
    query: String,
) -> Result<HashMap<String, String>> {
    let roots = clone_roots(&state)?;
    tauri::async_runtime::spawn_blocking(move || Ok(sessions::search_contents(&roots, &query)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn convert_session(state: State<'_, Shared>, args: ConvertArgs) -> Result<Value> {
    let roots = clone_roots(&state)?;
    let shared = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = convert::convert(&roots, &args)?;
        if let Ok(mut b) = shared.lock() {
            b.cache.invalidate_codex_titles();
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn clone_session(state: State<'_, Shared>, args: ConvertArgs) -> Result<Value> {
    let roots = clone_roots(&state)?;
    let shared = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = convert::clone_session(&roots, &args)?;
        if args.provider_id == Provider::Codex {
            if let Ok(mut b) = shared.lock() {
                b.cache.invalidate_codex_titles();
            }
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn reveal_path(app: tauri::AppHandle, state: State<'_, Shared>, path: String) -> Result<()> {
    let roots = clone_roots(&state)?;
    let verified = tauri::async_runtime::spawn_blocking(move || {
        roots
            .verify(Provider::Claude, &path, None)
            .or_else(|_| roots.verify(Provider::Codex, &path, None))
    })
    .await
    .map_err(|e| e.to_string())??;
    app.opener()
        .reveal_item_in_dir(verified)
        .map_err(|e| e.to_string())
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
    tauri::async_runtime::spawn_blocking(move || manager.spawn(args, on_event))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn pty_write(pty_state: State<'_, SharedPty>, pane_id: String, data: String) -> Result<()> {
    pty_state.write(&pane_id, &data)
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
    tauri::async_runtime::spawn_blocking(move || Ok(manager.inspect(&pane_id)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pty_has_any_busy(pty_state: State<'_, SharedPty>) -> Result<bool> {
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || Ok(manager.has_any_busy()))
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
    let roots = clone_roots(&state)?;
    let manager = pty_state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        Ok(manager.detect_session(&pane_id, &roots, &claimed_ids))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn set_theme(window: tauri::WebviewWindow, theme: String) -> Result<()> {
    let (tauri_theme, bg) = match theme.as_str() {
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

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> Value {
    json!({
        "version": app.package_info().version.to_string(),
        "os": std::env::consts::OS,
        "homeDir": dirs::home_dir().map(|p| p.to_string_lossy().into_owned()),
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
    }))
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
            app.manage(Arc::new(Mutex::new(Backend::new(roots))));
            app.manage(Arc::new(PtyManager::default()));
            tauri::async_runtime::spawn_blocking(pty::cleanup_old_pastes);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_sessions,
            rename_session,
            delete_session,
            preview_session,
            search_session_contents,
            convert_session,
            clone_session,
            reveal_path,
            pick_directory,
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
            set_theme,
            set_window_attention,
            open_external,
            open_web_link,
            app_info,
            check_updates
        ])
        .build(tauri::generate_context!())
        .expect("无法构建 Session Manager");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app_handle.state::<SharedPty>().kill_all();
        }
    });
}
