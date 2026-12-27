use crate::model::Result;
use crate::updater::{PreparedUpdateInfo, UpdateProgressEvent};
use crate::window::{flush_ui_window_state, SharedUiState};
use crate::{docs, updater};
use crate::{release_url, SharedPty, SharedUpdater};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::State;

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
pub(crate) async fn check_updates(app: tauri::AppHandle) -> Result<Value> {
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
        "trial": cfg!(feature = "trial-keychain"),
    }))
}

#[tauri::command]
pub(crate) async fn prepare_update(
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
pub(crate) async fn apply_update(
    app: tauri::AppHandle,
    updater_state: State<'_, SharedUpdater>,
    pty_state: State<'_, SharedPty>,
    ui_state: State<'_, SharedUiState>,
    version: String,
) -> Result<Value> {
    if !pty_state.exit_sealed() {
        return Err("工作区状态已变化，请重新确认更新".into());
    }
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
