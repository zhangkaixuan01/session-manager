use crate::model::Result;
use crate::release_url;
use crate::{notify, updater};
use serde_json::{json, Value};
use tauri_plugin_opener::OpenerExt;

/// 系统通知（异步命令：WinRT / AppKit 调用不占用主线程）
#[tauri::command]
pub(crate) async fn notify_desktop(
    app: tauri::AppHandle,
    args: notify::DesktopNotifyArgs,
) -> Result<()> {
    notify::show(&app, args);
    Ok(())
}

#[tauri::command]
pub(crate) fn open_external(app: tauri::AppHandle, url: String) -> Result<()> {
    if !release_url(&url) {
        return Err("仅允许打开本项目的 GitHub Release 地址".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn open_web_link(app: tauri::AppHandle, url: String) -> Result<()> {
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
pub(crate) fn app_info(
    app: tauri::AppHandle,
    ui_state: tauri::State<'_, crate::window::SharedUiState>,
) -> Value {
    updater::signal_ready(&app.package_info().version.to_string());
    let mut installed = json!({});
    let mut versions = json!({});
    for cmd in ["claude", "codex", "gemini"] {
        let exe = crate::cli::find(cmd);
        installed[cmd] = json!(exe.is_some());
        if let Some(version) = exe
            .as_deref()
            .and_then(|p| crate::cli::installed_version(cmd, p))
        {
            versions[cmd] = json!(version);
        }
    }
    json!({
        "workspaceSaved": ui_state.lock().map(|state| state.1.workspace_saved).unwrap_or(true),
        "version": app.package_info().version.to_string(),
        "os": std::env::consts::OS,
        "homeDir": dirs::home_dir().map(|p| p.to_string_lossy().into_owned()),
        "trial": cfg!(feature = "trial-keychain"),
        "installKind": updater::detect_install_kind(),
        "installedProviders": installed,
        "installedVersions": versions,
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
