use serde_json::json;
use session_manager::{
    model::Provider,
    sessions,
    storage::{Roots, ScanIssues, MAX_HISTORY},
    Backend,
};
use std::fs;

const ID: &str = "11111111-1234-4321-8000-0123456789ab";

fn verify_rollback(compressed: bool, escaped: bool) {
    let dir = tempfile::tempdir().unwrap();
    let roots = Roots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        gemini: dir.path().join("gemini"),
        sqlite_home: None,
    };
    let ext = if compressed { "jsonl.zst" } else { "jsonl" };
    let path = roots
        .codex
        .join(format!("sessions/rollout-test-{ID}.{ext}"));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let message = |role: &str, text: &str| {
        format!(
            "{}\n",
            json!({"type":"response_item","payload":{"type":"message","role":role,"content":text}})
        )
    };
    let mut rows = format!(
        "{}\n",
        json!({"type":"session_meta","payload":{"id":ID,"cwd":"/test"}})
    );
    rows += &message("user", "withdrawn request");
    rows += &message("assistant", "withdrawn response");
    for _ in 0..40 {
        rows.push_str("{}\n");
    }
    // Put the marker across the 64 KiB read boundary, outside both quick windows.
    let event = json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}})
        .to_string();
    let padding = 64 * 1024 - rows.len() - event.find("thread_rolled_back").unwrap() - 7;
    rows += &" ".repeat(padding);
    if escaped {
        rows += &event.replace("rolled_back", r"rolled\u005fback");
    } else {
        rows += &event;
    }
    rows.push('\n');
    rows += &message("user", "current request");
    rows += &message("assistant", "current response");
    rows += &format!(
        "{}\n",
        json!({"type":"metadata","padding":"x".repeat(300*1024)})
    );
    rows.push_str("{}\n");
    let bytes = if compressed {
        zstd::stream::encode_all(rows.as_bytes(), 1).unwrap()
    } else {
        rows.into_bytes()
    };
    fs::write(&path, bytes).unwrap();
    let b = Backend::new(roots.clone());
    for _ in 0..2 {
        let listed = b.list(Provider::Codex);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].title.as_deref(), Some("current request"));
        assert_eq!(listed[0].summary.as_deref(), Some("current response"));
    }
    assert!(sessions::search_contents(&roots, "withdrawn").is_empty());
}

#[test]
fn codex_middle_rollback_replaces_the_automatic_title_and_summary() {
    verify_rollback(false, false);
    verify_rollback(false, true);
}

#[test]
fn codex_compressed_rollback_after_the_first_forty_records_updates_metadata() {
    verify_rollback(true, false);
}

#[test]
fn unverifiable_codex_history_omits_excerpts_and_preserves_the_warning_on_cache_hits() {
    use std::io::{Seek, SeekFrom, Write};
    let dir = tempfile::tempdir().unwrap();
    let roots = Roots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        gemini: dir.path().join("gemini"),
        sqlite_home: None,
    };
    let path = roots
        .codex
        .join(format!("sessions/rollout-test-{ID}.jsonl"));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut f = fs::File::create(&path).unwrap();
    writeln!(
        f,
        "{}",
        json!({"type":"session_meta","payload":{"id":ID,"cwd":"/demo"}})
    )
    .unwrap();
    writeln!(
        f,
        "{}",
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":"old"}})
    )
    .unwrap();
    f.write_all("{}\n".repeat(40).as_bytes()).unwrap();
    f.seek(SeekFrom::Start(MAX_HISTORY)).unwrap();
    f.write_all(b"\n{}\n").unwrap();
    drop(f);
    let backend = Backend::new(roots);
    for _ in 0..2 {
        let mut issues = ScanIssues::default();
        let listed = backend.list_checked(Provider::Codex, &mut issues);
        assert_eq!(listed[0].title.as_deref(), Some("demo"));
        assert!(listed[0].summary.is_none());
        assert!(issues.first.unwrap().contains("64 MiB"));
    }
}
