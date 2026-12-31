mod backend;
mod cli;
mod commands;
pub mod convert;
pub mod db;
pub mod docs;
mod feishu;
pub mod gemini;
pub mod model;
pub mod notify;
mod persistence;
pub mod pty;
mod remote_reply;
pub mod sessions;
pub mod storage;
pub mod updater;
mod window;

pub use backend::Backend;
use pty::PtyManager;
use std::sync::Arc;
use tauri::Manager;
use updater::UpdateManager;
use window::{flush_ui_window_state, SharedUiState};

type Shared = Arc<Backend>;
type SharedPty = Arc<PtyManager>;
type SharedUpdater = Arc<UpdateManager>;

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

// The macOS predefined Quit item calls NSApplication.terminate: directly.
// Ask the main window to close so the same busy check and draft flush run for ⌘Q.
#[cfg(target_os = "macos")]
fn desktop_menu(handle: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    let menu = Menu::default(handle)?;
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.first() {
        for (position, item) in app_menu.items()?.into_iter().enumerate() {
            if let MenuItemKind::Predefined(quit) = item {
                let label = quit.text()?;
                if label == "Quit" || label.starts_with("Quit ") {
                    let guarded =
                        MenuItem::with_id(handle, "quit-after-save", label, true, Some("Cmd+Q"))?;
                    app_menu.remove(&quit)?;
                    app_menu.insert(&guarded, position)?;
                    break;
                }
            }
        }
    }
    Ok(menu)
}

pub fn build_app() -> tauri::App<tauri::Wry> {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(desktop_menu).on_menu_event(|app, event| {
        if event.id().as_ref() == "quit-after-save" {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
                let _ = main.close();
            }
        }
    });
    builder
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
            app.manage(Arc::new(backend));
            app.manage(feishu::Bridge::default());
            app.manage(Arc::new(PtyManager::default()));
            app.manage(Arc::new(UpdateManager::default()));
            window::initialize(app, local_data_dir);

            let app_for_notify = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                notify::prepare(&app_for_notify);
                pty::cleanup_old_pastes();
                feishu::image::cleanup_stale(&std::env::temp_dir());
                updater::cleanup_old_updates();
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            feishu::feishu_connect,
            feishu::feishu_refresh_pairing,
            feishu::feishu_remember,
            feishu::feishu_reconfigure,
            feishu::feishu_restore,
            feishu::feishu_disconnect,
            feishu::feishu_send,
            feishu::reactions::feishu_react,
            feishu::image::feishu_image,
            feishu::feishu_input,
            commands::terminal::agent_local,
            feishu::feishu_control,
            commands::history::list_sessions,
            commands::history::rename_session,
            commands::history::delete_session,
            commands::history::preview_session,
            commands::history::cancel_preview,
            commands::history::search_session_contents,
            commands::history::cancel_session_search,
            commands::history::export_session,
            commands::history::convert_session,
            commands::documents::pick_directory,
            commands::documents::pick_doc_files,
            commands::documents::pick_save_doc_file,
            commands::documents::read_doc_file,
            commands::documents::stat_doc_file,
            commands::documents::write_doc_file,
            commands::documents::load_doc_workspace,
            commands::documents::save_doc_workspace,
            commands::documents::list_project_docs,
            commands::documents::resolve_doc_links,
            commands::documents::reveal_doc_in_folder,
            commands::documents::load_todos,
            commands::documents::save_todos,
            commands::terminal::save_clipboard_image,
            commands::terminal::pty_spawn,
            commands::terminal::pty_write,
            commands::terminal::pty_resize,
            commands::terminal::pty_kill,
            commands::terminal::pty_kill_all,
            commands::terminal::pty_sync_cwd,
            commands::terminal::pty_poll_cwd,
            commands::terminal::pty_inspect,
            commands::terminal::pty_exit_status,
            commands::terminal::pty_begin_exit,
            commands::terminal::pty_cancel_exit,
            commands::terminal::pty_detect_session,
            commands::terminal::resolve_git_branch,
            window::set_theme,
            window::mark_workspace_saved,
            window::set_window_attention,
            commands::desktop::notify_desktop,
            commands::desktop::open_external,
            commands::desktop::open_web_link,
            commands::desktop::app_info,
            commands::updates::check_updates,
            commands::updates::prepare_update,
            commands::updates::apply_update
        ])
        .build(tauri::generate_context!())
        .expect("无法构建 Session Manager")
}

pub fn run() {
    build_app().run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            flush_ui_window_state(app_handle.state::<SharedUiState>().inner());
            docs::flush_todos_io_barrier();
            app_handle.state::<SharedPty>().kill_all();
            feishu::image::cleanup(app_handle.state::<feishu::Bridge>().inner());
        }
    });
}
