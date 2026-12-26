//! CI-only driver for the real desktop builder with the production frontend.
//! The shipping binary has no test listener, injected code or debugging port.
use std::{sync::mpsc, thread, time::Duration};
use tauri::{Listener, Manager};

fn main() {
    assert_eq!(
        std::env::var("RUNNER_ENVIRONMENT").as_deref(),
        Ok("github-hosted")
    );
    assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
    let app = session_manager::build_app();
    let (tx, rx) = mpsc::channel();
    app.listen("native-input-result", move |event| {
        let _ = tx.send(event.payload().to_owned());
    });
    let handle = app.handle().clone();
    let driver = thread::spawn(move || {
        // Navigation may still be in progress. The script runs once per loaded page.
        let mut result = None;
        for _ in 0..120 {
            if let Ok(payload) = rx.recv_timeout(Duration::from_millis(300)) {
                result = Some(payload);
                break;
            }
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.eval(include_str!("native_input.js"));
            }
        }
        handle.exit(0);
        result
    });
    app.run_return(|_, _| {});
    let payload = driver.join().unwrap().expect("No WebView response");
    let message: String = serde_json::from_str(&payload).unwrap();
    assert_eq!(message, "ok");
    println!("Native WebView: Chinese text, quick switch, Tab, Esc and focus OK");
}
