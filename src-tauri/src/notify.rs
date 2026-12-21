//! 系统通知：后台 / 前台的 Agent「已完成」「待确认」提醒，点击后聚焦主窗口并定位到对应终端窗格。
//!
//! - Windows：WinRT Toast（`tauri-winrt-notification`）。启动时在 HKCU 登记 AppUserModelID，
//!   便携版没有开始菜单快捷方式也能正常弹出。
//! - macOS：`mac-notification-sys`，在独立线程里等待点击回调。
//! - 其他平台：静默忽略（任务栏 / 标题提醒仍然生效）。

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotifyArgs {
    pub pane_id: String,
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NotificationActivated {
    pane_id: String,
}

/// 通知被点击：恢复并聚焦主窗口，再通知前端定位窗格
fn activate(app: &AppHandle, pane_id: String) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.emit("notification-activated", NotificationActivated { pane_id });
    }
}

/// 截断过长文本，避免系统通知被异常内容撑爆
fn clip(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub fn show(app: &AppHandle, args: DesktopNotifyArgs) {
    let title = clip(&args.title, 80);
    let body = clip(&args.body, 160);
    if title.is_empty() {
        return;
    }
    platform::show(app, args.pane_id, title, body);
}

/// 启动时的一次性平台准备（Windows 登记 AUMID）；失败不影响应用启动
pub fn prepare(app: &AppHandle) {
    platform::prepare(app);
}

#[cfg(windows)]
mod platform {
    use super::activate;
    use tauri::{AppHandle, Manager};
    use tauri_winrt_notification::{Duration, Sound, Toast};

    const ICON_FILE: &str = "notify-icon.png";
    static ICON_BYTES: &[u8] = include_bytes!("../../build/icon.png");

    fn app_id(app: &AppHandle) -> String {
        app.config().identifier.clone()
    }

    pub fn prepare(app: &AppHandle) {
        let id = app_id(app);
        let product = app
            .config()
            .product_name
            .clone()
            .unwrap_or_else(|| "Session Manager".to_string());
        let icon_path = app
            .path()
            .app_local_data_dir()
            .ok()
            .map(|dir| dir.join(ICON_FILE))
            .and_then(|path| {
                if !path.is_file() {
                    if let Some(parent) = path.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    std::fs::write(&path, ICON_BYTES).ok()?;
                }
                Some(path)
            });
        // 未打包桌面应用的官方登记方式：HKCU\Software\Classes\AppUserModelId\<AUMID>
        let Ok(key) = windows_registry::CURRENT_USER
            .create(format!("Software\\Classes\\AppUserModelId\\{id}"))
        else {
            return;
        };
        let _ = key.set_string("DisplayName", &product);
        if let Some(icon) = icon_path {
            let _ = key.set_string("IconUri", icon.to_string_lossy());
        }
    }

    pub fn show(app: &AppHandle, pane_id: String, title: String, body: String) {
        let app_for_click = app.clone();
        let mut toast = Toast::new(&app_id(app))
            .title(&title)
            .duration(Duration::Short)
            .sound(Some(Sound::Default))
            .on_activated(move |_| {
                activate(&app_for_click, pane_id.clone());
                Ok(())
            });
        if !body.is_empty() {
            toast = toast.text1(&body);
        }
        let _ = toast.show();
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::activate;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Once;
    use tauri::AppHandle;

    /// 同时等待点击回调的线程上限；超过后新通知不再等待点击（仍会弹出，点击只会唤起应用）
    const MAX_WAITERS: usize = 4;
    static WAITERS: AtomicUsize = AtomicUsize::new(0);
    static INIT: Once = Once::new();

    pub fn prepare(app: &AppHandle) {
        let id = app.config().identifier.clone();
        INIT.call_once(move || {
            let _ = mac_notification_sys::set_application(&id);
        });
    }

    pub fn show(app: &AppHandle, pane_id: String, title: String, body: String) {
        prepare(app);
        let wait = WAITERS.fetch_add(1, Ordering::SeqCst) < MAX_WAITERS;
        if !wait {
            WAITERS.fetch_sub(1, Ordering::SeqCst);
        }
        let app = app.clone();
        std::thread::spawn(move || {
            let response = mac_notification_sys::Notification::new()
                .title(&title)
                .message(&body)
                .default_sound()
                .wait_for_click(wait)
                .asynchronous(!wait)
                .send();
            if wait {
                WAITERS.fetch_sub(1, Ordering::SeqCst);
                if matches!(
                    response,
                    Ok(mac_notification_sys::NotificationResponse::Click)
                ) {
                    activate(&app, pane_id);
                }
            }
        });
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use tauri::AppHandle;

    pub fn prepare(_app: &AppHandle) {}

    pub fn show(_app: &AppHandle, _pane_id: String, _title: String, _body: String) {
        let _ = super::activate;
    }
}

#[cfg(test)]
mod tests {
    use super::clip;

    #[test]
    fn clip_keeps_short_text_and_truncates_long_text_by_chars() {
        assert_eq!(clip("  前端重构  ", 10), "前端重构");
        assert_eq!(clip("一二三四五六", 4), "一二三…");
        assert_eq!(clip("", 4), "");
    }
}
