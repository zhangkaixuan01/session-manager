//! 系统通知：后台 / 前台的 Agent「已完成」「待确认」提醒，点击后聚焦主窗口并定位到对应终端窗格。
//!
//! - Windows：直接调用 WinRT `ToastNotification`，在进程内有界保留活跃通知 COM 对象直到点击或用户关闭，
//!   避免包装库提前 `Drop` 导致 `Activated` 点击回调失效；并按窗格设置 `Tag` + `Group`，新提醒自动替换同窗格旧卡片。
//!   启动时在 HKCU 登记 AppUserModelID，便携版没有开始菜单快捷方式也能正常弹出。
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

/// 通知被点击：切回主线程顺序恢复最小化窗口、置前聚焦，再通知前端定位闪烁对应窗格
/// （后台线程直接调 `unminimize` 在 Windows tao 下是异步投递，紧接的 `set_focus` 会因最小化标志未清而静默失效）
fn activate(app: &AppHandle, pane_id: String) {
    let app_on_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = app_on_main.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            let _ = win.emit("notification-activated", NotificationActivated { pane_id });
        }
    });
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

/// WinRT `ToastNotification::SetTag` 要求非空且不超过 16 个字符：取窗格 ID 末尾有效字符构造稳定短标识
fn toast_tag(pane_id: &str) -> String {
    let alnum: Vec<char> = pane_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    if alnum.is_empty() {
        return "p-default".to_string();
    }
    let start = alnum.len().saturating_sub(14);
    let suffix: String = alnum[start..].iter().collect();
    format!("p-{suffix}")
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
    use super::{activate, toast_tag};
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};
    use tauri::{AppHandle, Manager};
    use windows::{
        core::{h, IInspectable, HSTRING},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{
            ToastDismissalReason, ToastDismissedEventArgs, ToastFailedEventArgs, ToastNotification,
            ToastNotificationManager,
        },
    };

    const ICON_FILE: &str = "notify-icon.png";
    const TOAST_GROUP: &str = "sm-attention";
    const MAX_RETAINED_TOASTS: usize = 16;
    static ICON_BYTES: &[u8] = include_bytes!("../../build/icon.png");
    static NEXT_TOAST_ID: AtomicU64 = AtomicU64::new(1);

    struct RetainedToast {
        id: u64,
        tag: String,
        _toast: ToastNotification,
    }

    fn active_toasts() -> &'static Mutex<VecDeque<RetainedToast>> {
        static STORE: OnceLock<Mutex<VecDeque<RetainedToast>>> = OnceLock::new();
        STORE.get_or_init(|| Mutex::new(VecDeque::with_capacity(MAX_RETAINED_TOASTS)))
    }

    fn release_toast(id: u64) {
        if let Ok(mut guard) = active_toasts().lock() {
            guard.retain(|item| item.id != id);
        }
    }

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

    fn build_toast_xml(title: &str, body: &str) -> windows::core::Result<XmlDocument> {
        let xml = XmlDocument::new()?;
        let toast_el = xml.CreateElement(h!("toast"))?;
        toast_el.SetAttribute(h!("duration"), h!("short"))?;

        let visual_el = xml.CreateElement(h!("visual"))?;
        let binding_el = xml.CreateElement(h!("binding"))?;
        binding_el.SetAttribute(h!("template"), h!("ToastGeneric"))?;

        let title_el = xml.CreateElement(h!("text"))?;
        title_el.SetAttribute(h!("id"), h!("1"))?;
        title_el.SetInnerText(&HSTRING::from(title))?;
        binding_el.AppendChild(&title_el)?;

        if !body.is_empty() {
            let body_el = xml.CreateElement(h!("text"))?;
            body_el.SetAttribute(h!("id"), h!("2"))?;
            body_el.SetInnerText(&HSTRING::from(body))?;
            binding_el.AppendChild(&body_el)?;
        }

        visual_el.AppendChild(&binding_el)?;
        toast_el.AppendChild(&visual_el)?;
        xml.AppendChild(&toast_el)?;
        Ok(xml)
    }

    pub fn show(app: &AppHandle, pane_id: String, title: String, body: String) {
        let Ok(xml) = build_toast_xml(&title, &body) else {
            return;
        };
        let Ok(toast) = ToastNotification::CreateToastNotification(&xml) else {
            return;
        };

        let tag = toast_tag(&pane_id);
        let _ = toast.SetTag(&HSTRING::from(&tag));
        let _ = toast.SetGroup(&HSTRING::from(TOAST_GROUP));

        let id = NEXT_TOAST_ID.fetch_add(1, Ordering::Relaxed);
        let app_for_click = app.clone();
        let pane_for_click = pane_id;
        let _ = toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
            move |_, _| {
                release_toast(id);
                activate(&app_for_click, pane_for_click.clone());
                Ok(())
            },
        ));
        // 横幅 7s 超时收进通知中心（TimedOut）时保留句柄，确保用户稍后从通知中心点击仍能触发定位；
        // 用户主动划掉（UserCanceled）或程序隐藏（ApplicationHidden）时立即释放。
        let _ = toast.Dismissed(&TypedEventHandler::<
            ToastNotification,
            ToastDismissedEventArgs,
        >::new(move |_, args| {
            let should_release = args
                .as_ref()
                .and_then(|a| a.Reason().ok())
                .is_some_and(|r| {
                    r == ToastDismissalReason::UserCanceled
                        || r == ToastDismissalReason::ApplicationHidden
                });
            if should_release {
                release_toast(id);
            }
            Ok(())
        }));
        let _ = toast.Failed(
            &TypedEventHandler::<ToastNotification, ToastFailedEventArgs>::new(move |_, _| {
                release_toast(id);
                Ok(())
            }),
        );

        let Ok(notifier) =
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id(app)))
        else {
            return;
        };

        if let Ok(mut guard) = active_toasts().lock() {
            // 同窗格旧通知会被相同 (Tag, Group) 原地替换，同步释放旧 COM 引用
            guard.retain(|item| item.tag != tag);
            while guard.len() >= MAX_RETAINED_TOASTS {
                guard.pop_front();
            }
            guard.push_back(RetainedToast {
                id,
                tag,
                _toast: toast.clone(),
            });
        }

        if notifier.Show(&toast).is_err() {
            release_toast(id);
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{activate, toast_tag};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Once;
    use tauri::AppHandle;

    /// 同时等待点击回调的线程上限；超过后新通知不再等待点击（仍会弹出，点击只会唤起应用）
    const MAX_WAITERS: usize = 4;
    static WAITERS: AtomicUsize = AtomicUsize::new(0);
    static INIT: Once = Once::new();

    pub fn prepare(app: &AppHandle) {
        let _ = toast_tag;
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

    pub fn prepare(_app: &AppHandle) {
        let _ = super::toast_tag;
    }

    pub fn show(_app: &AppHandle, _pane_id: String, _title: String, _body: String) {
        let _ = super::activate;
    }
}

#[cfg(test)]
mod tests {
    use super::{clip, toast_tag};

    #[test]
    fn clip_keeps_short_text_and_truncates_long_text_by_chars() {
        assert_eq!(clip("  前端重构  ", 10), "前端重构");
        assert_eq!(clip("一二三四五六", 4), "一二三…");
        assert_eq!(clip("", 4), "");
    }

    #[test]
    fn toast_tag_stays_within_winrt_16_char_limit_and_distinguishes_panes() {
        let t1 = toast_tag("pane-019f5b1a-7c4e-7000-8abc-112233445566");
        let t2 = toast_tag("pane-019f5b1a-7c4e-7000-8abc-112233445577");
        assert!(t1.len() <= 16 && !t1.is_empty());
        assert!(t2.len() <= 16 && !t2.is_empty());
        assert_ne!(t1, t2);
        assert_eq!(toast_tag("///"), "p-default");
    }
}
