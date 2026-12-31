use crate::model::Result;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::Manager;
use tauri::State;

fn default_theme_str() -> String {
    "dark".to_owned()
}

// Older releases always wrote a workspace on startup. A missing field in
// an existing preferences file is different from a new installation.
fn legacy_workspace_saved() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UiWindowState {
    // Keep only a presence flag outside WebView storage, never the pane data.
    #[serde(default = "legacy_workspace_saved")]
    pub(crate) workspace_saved: bool,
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
            workspace_saved: false,
            theme: default_theme_str(),
            x: None,
            y: None,
            width: None,
            height: None,
            maximized: false,
        }
    }
}

pub(crate) type SharedUiState = Arc<Mutex<(Option<PathBuf>, UiWindowState)>>;

fn load_ui_window_state(path: Option<&Path>) -> UiWindowState {
    let Some(p) = path else {
        return UiWindowState::default();
    };
    fs::read(p)
        .ok()
        .and_then(|b| serde_json::from_slice::<UiWindowState>(&b).ok())
        .unwrap_or_default()
}

pub(crate) fn flush_ui_window_state(shared: &SharedUiState) {
    // Serialize theme changes and close snapshots. Read the newest state only
    // after entering the writer so a late background task cannot regress it.
    static WRITER: Mutex<()> = Mutex::new(());
    let Ok(_writing) = WRITER.lock() else { return };
    let Ok((Some(path), snapshot)) = shared.lock().map(|state| state.clone()) else {
        return;
    };
    let persist = || -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let bytes = serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?;
        let original = crate::persistence::read_optional(&path)?;
        if original.as_deref() != Some(&bytes) {
            crate::persistence::checked_write(&path, &bytes, original.as_deref())?;
        }
        Ok(())
    };
    if persist().is_err() {
        eprintln!("窗口偏好保存失败，保留上次有效配置");
    }
}

fn apply_native_window_theme(window: &tauri::WebviewWindow, theme: &str) -> Result<()> {
    let (tauri_theme, bg) = match theme {
        "light" => (
            tauri::Theme::Light,
            tauri::webview::Color(242, 243, 246, 255),
        ),
        "dark" => (tauri::Theme::Dark, tauri::webview::Color(29, 30, 35, 255)),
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

pub(crate) fn initialize(app: &tauri::App, local_data_dir: Option<PathBuf>) {
    let ui_state_path = local_data_dir.map(|d| d.join("ui-state.json"));
    let initial_ui = load_ui_window_state(ui_state_path.as_deref());
    let shared_ui: SharedUiState = Arc::new(Mutex::new((ui_state_path, initial_ui.clone())));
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
}

#[tauri::command]
pub(crate) fn mark_workspace_saved(ui_state: State<'_, SharedUiState>) -> Result<()> {
    let mut guard = ui_state.lock().map_err(|e| e.to_string())?;
    if !guard.1.workspace_saved {
        guard.1.workspace_saved = true;
        drop(guard);
        let shared = ui_state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || flush_ui_window_state(&shared));
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn set_theme(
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
pub(crate) fn set_window_attention(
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinguish_missing_webview_data_from_first_launch() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("window.json");
        let first = load_ui_window_state(Some(&path));
        assert!(!first.workspace_saved);
        fs::write(&path, serde_json::to_vec(&first).unwrap()).unwrap();
        assert!(!load_ui_window_state(Some(&path)).workspace_saved);
        fs::write(&path, br#"{"theme":"light","maximized":false}"#).unwrap();
        assert!(load_ui_window_state(Some(&path)).workspace_saved);
    }

    #[test]
    fn late_window_writes_use_latest_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("window.json");
        let shared = Arc::new(Mutex::new((Some(path.clone()), UiWindowState::default())));
        let writer = shared.clone();
        let job = std::thread::spawn(move || flush_ui_window_state(&writer));
        {
            let mut s = shared.lock().unwrap();
            s.1.theme = "light".into();
            s.1.width = Some(1010);
        }
        flush_ui_window_state(&shared);
        job.join().unwrap();
        let state = load_ui_window_state(Some(&path));
        assert_eq!(state.theme, "light");
        assert_eq!(state.width, Some(1010));
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }
}
