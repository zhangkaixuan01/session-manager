use crate::model::Result;
use crate::release_url;
use crate::{notify, updater};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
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
pub(crate) fn app_info(app: tauri::AppHandle) -> Value {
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
