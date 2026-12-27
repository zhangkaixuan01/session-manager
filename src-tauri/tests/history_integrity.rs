use serde_json::{json, Value};
use session_manager::{
    db, gemini,
    model::{Provider, RenameArgs},
    sessions,
    storage::{self, Roots},
    Backend,
};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

const ID: &str = "11111111-1234-4321-8000-0123456789ab";
const OTHER: &str = "22222222-1234-4321-8000-0123456789ab";

fn roots(dir: &Path) -> Roots {
    Roots {
        claude: dir.join("claude"),
        codex: dir.join("codex"),
        gemini: dir.join("gemini"),
        sqlite_home: None,
    }
}

fn chat(r: &Roots, name: &str) -> PathBuf {
    r.gemini
        .join("tmp/demo/chats")
        .join(format!("session-{name}.jsonl"))
}

fn gemini_user(body: &str) -> Value {
    json!({"id":"user1","timestamp":"2026-12-26T14:00:00Z","type":"user","content":body})
}

#[test]
fn editable_titles_round_trip_without_changing_list_summaries() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let cache = dir.path().join("cache");
    let long = format!("{}  结尾", "a".repeat(200));
    let claude = r.claude.join("projects/root/demo.jsonl");
    let codex = r.codex.join("sessions/demo.jsonl");
    let gemini = chat(&r, "2026");
    storage::write_new(
        &claude,
        &[json!({"type":"custom-title","sessionId":ID,"customTitle":long})],
    )
    .unwrap();
    storage::write_new(
        &codex,
        &[json!({"type":"session_meta","payload":{"id":ID}})],
    )
    .unwrap();
    storage::append(
        &r.codex.join("session_index.jsonl"),
        &json!({"id":ID,"thread_name":long}),
    )
    .unwrap();
    storage::write_new(
        &gemini,
        &[json!({"sessionId":ID,"summary":long}), gemini_user("hello")],
    )
    .unwrap();
    for (provider, path) in [
        (Provider::Claude, claude),
        (Provider::Codex, codex),
        (Provider::Gemini, gemini),
    ] {
        for _ in 0..2 {
            let row = Backend::with_cache_dir(r.clone(), &cache)
                .list(provider)
                .pop()
                .unwrap();
            assert_eq!(row.title.as_deref().unwrap().chars().count(), 160);
            assert_eq!(row.editable_title.as_ref(), Some(&long));
            assert_eq!(
                sessions::resolve_saved_title(&r, provider, ID, &path).as_ref(),
                Some(&long)
            );
        }
    }
}

#[test]
fn gemini_rejects_rename_if_the_append_wont_fit() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session-test.jsonl");
    let f = fs::File::create(&path).unwrap();
    for size in [
        storage::MAX_HISTORY - 1,
        storage::MAX_HISTORY,
        storage::MAX_HISTORY + 1,
    ] {
        f.set_len(size).unwrap();
        assert!(gemini::rename_file(&path, "new").is_err());
        assert_eq!(fs::metadata(&path).unwrap().len(), size);
    }
}

#[test]
fn codex_rename_cannot_grow_the_index_beyond_its_read_limit() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let path = r.codex.join(format!("sessions/rollout-test-{ID}.jsonl"));
    storage::write_new(&path, &[json!({"type":"session_meta","payload":{"id":ID}})]).unwrap();
    let index = r.codex.join("session_index.jsonl");
    let size = storage::MAX_HISTORY - 1;
    fs::File::create(&index).unwrap().set_len(size).unwrap();
    let err = Backend::new(r)
        .rename(RenameArgs {
            provider_id: Provider::Codex,
            session_id: ID.to_owned(),
            source_path: path.to_string_lossy().into_owned(),
            new_title: "new".into(),
        })
        .unwrap_err();
    assert!(err.contains("64 MiB"));
    assert_eq!(fs::metadata(index).unwrap().len(), size);
}

#[test]
fn subagents_cannot_consume_a_hit_slot_or_a_providers_turn() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let log = r.codex.join("sessions");
    let codex_user = json!({"type":"response_item","payload":{"type":"message","role":"user","content":"needle"}});
    storage::write_new(
        &log.join("a.jsonl"),
        &[
            json!({"type":"session_meta","payload":{"id":ID}}),
            codex_user.clone(),
        ],
    )
    .unwrap();
    for n in 0..121 {
        storage::write_new(&log.join(format!("b{n}.jsonl")),&[json!({"type":"session_meta","payload":{"id":n.to_string(),"source":{"subagent":"review"}}}),codex_user.clone()]).unwrap();
        storage::write_new(
            &r.claude.join(format!("projects/demo/{n}.jsonl")),
            &[json!({"type":"user","sessionId":n.to_string(),"message":{"content":"needle"}})],
        )
        .unwrap();
    }
    let only = sessions::search_filtered(&r, "needle", Some(Provider::Codex), "local").unwrap();
    assert_eq!(only.by_source.len(), 1);
    assert!(!only.limited);
    let all = sessions::search_filtered(&r, "needle", None, "local").unwrap();
    assert_eq!(all.by_source.len(), 120);
    assert!(all.limited);
    assert!(all.hits.contains_key(&format!("codex:{ID}")));
}

#[test]
fn canonical_gemini_copy_also_suppresses_obsolete_body_hits_after_a_cache_hit() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let current = chat(&r, "new");
    let old = chat(&r, "old").with_extension("json");
    storage::write_new(
        &current,
        &[json!({"sessionId":ID}), gemini_user("current only")],
    )
    .unwrap();
    fs::write(
        &old,
        json!({"sessionId":ID,"messages":[gemini_user("obsolete only")]}).to_string(),
    )
    .unwrap();
    let b = Backend::new(r.clone());
    assert_eq!(Path::new(&b.list(Provider::Gemini)[0].source_path), current);
    assert!(sessions::search_contents(&r, "obso").is_empty());
    assert!(sessions::search_contents(&r, "obsolete").is_empty());
    assert!(sessions::search_contents(&r, "current").contains_key(ID));
    fs::remove_file(&current).unwrap();
    assert!(sessions::search_contents(&r, "obsolete").contains_key(ID));
}

#[test]
fn search_uses_filename_fallback_and_does_not_merge_distinct_sources() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let p = r.claude.join("projects").join(OTHER);
    for index in [1, 2] {
        let file = p.join(format!("{index}-{ID}.jsonl"));
        storage::write_new(
            &file,
            &[json!({"type":"user","message":{"content":format!("needle{index}")}})],
        )
        .unwrap();
    }
    let hits = sessions::search_filtered(&r, "needle", None, "local").unwrap();
    assert!(hits.hits.contains_key(&format!("claude:{ID}")));
    assert_eq!(hits.by_source.len(), 2);
    for index in [1, 2] {
        let path = p.join(format!("{index}-{ID}.jsonl"));
        assert_eq!(
            hits.by_source[&format!("claude:{ID}:{}", path.display())],
            format!("needle{index}")
        );
    }
}

#[test]
fn gemini_mapping_changes_refresh_with_cached_original_project_hints() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let path = chat(&r, "new");
    storage::write_new(
        &path,
        &[
            json!({"sessionId":ID, "projectHash":gemini::sha256_hex("original")}),
            gemini_user("hello"),
        ],
    )
    .unwrap();
    let registry = r.gemini.join("projects.json");
    let marker = r.gemini.join("tmp/demo/.project_root");
    fs::write(&registry, r#"{"projects":{"first":"demo"}}"#).unwrap();
    let read = |dirs: &[String]| {
        let mut cache = sessions::Cache::with_disk_path(dir.path().join("cache.json"));
        sessions::scan_with_known_dirs(&r, Provider::Gemini, &mut cache, &HashMap::new(), dirs)
            .remove(0)
            .project_dir
    };
    assert_eq!(read(&[]).as_deref(), Some("first"));
    fs::write(&marker, "second").unwrap();
    assert_eq!(read(&[]).as_deref(), Some("second"));
    fs::remove_file(marker).unwrap();
    fs::remove_file(registry).unwrap();
    assert!(read(&[]).is_none());
    assert_eq!(read(&["original".into()]).as_deref(), Some("original"));
}

#[test]
fn patch_changes_content_revision_and_invalidates_narrower_negative_search() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let path = chat(&r, "new");
    storage::write_new(&path, &[json!({"sessionId":ID}), gemini_user("first")]).unwrap();
    let b = Backend::new(r.clone());
    let first = b.list(Provider::Gemini).remove(0);
    assert!(sessions::search_contents(&r, "seco").is_empty());
    storage::append(&path, &json!({"$patch":{"id":"user1","content":"second"}})).unwrap();
    let after = b.list(Provider::Gemini).remove(0);
    assert_eq!(first.last_active_at, after.last_active_at);
    assert_ne!(first.content_revision, after.content_revision);
    assert!(sessions::search_contents(&r, "second").contains_key(ID));
    assert!(sessions::search_contents(&r, "first").is_empty());
}

#[test]
fn codex_timestamp_column_variants_do_not_break_reads_or_replay_stale_writes() {
    for cols in [
        "",
        ",updated_at INTEGER",
        ",updated_at_ms INTEGER",
        ",updated_at INTEGER,updated_at_ms INTEGER",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let r = roots(dir.path());
        fs::create_dir(&r.codex).unwrap();
        let path = r.codex.join("state_5.sqlite");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(&format!("CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT NOT NULL{cols}); INSERT INTO threads(id,title) VALUES ('{ID}','old');")).unwrap();
        assert_eq!(db::titles(&r)[ID], "old");
        let retry = |timestamp, title: &str| {
            let mut pending = db::PendingRename {
                title: title.into(),
                timestamp,
                paths: vec![path.clone()],
            };
            let changed = pending.apply(ID, true);
            assert!(pending.paths.is_empty());
            changed
        };
        assert_eq!(retry(1_700_000_000_000, "fresh"), !cols.is_empty());
        assert!(!retry(1_600_000_000_000, "stale"));
        assert_eq!(
            db::titles(&r)[ID],
            if cols.is_empty() { "old" } else { "fresh" }
        );
    }
}

#[test]
fn same_length_edit_and_delete_retire_previous_search_misses() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let file = r.claude.join(format!("projects/demo/{ID}.jsonl"));
    let row =
        |text: &str| json!({"type":"user","sessionId":ID,"message":{"content":text}}).to_string();
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, row("aaaa")).unwrap();
    let before = fs::metadata(&file).unwrap();
    assert!(sessions::search_contents(&r, "bb").is_empty());
    fs::write(&file, row("bbbb")).unwrap();
    let changed = before.modified().unwrap() + std::time::Duration::from_secs(2);
    fs::OpenOptions::new()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(changed)
        .unwrap();
    assert_eq!(before.len(), fs::metadata(&file).unwrap().len());
    assert!(sessions::search_contents(&r, "bbb").contains_key(ID));
    fs::remove_file(file).unwrap();
    assert!(sessions::search_contents(&r, "bbb").is_empty());
}

#[test]
fn prefilter_preserves_escaped_text_image_labels_and_adjacent_content() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let file = r.claude.join(format!("projects/demo/{ID}.jsonl"));
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    let row = json!({"type":"user","sessionId":ID,"message":{"content":[{"type":"text","text":"你好"},{"type":"text","text":"世界"},{"type":"image"}]}});
    storage::write_new(&file, &[row]).unwrap();
    assert!(sessions::search_contents(&r, "好世").contains_key(ID));
    assert!(sessions::search_contents(&r, "图片附件").contains_key(ID));
    fs::write(
        file,
        r#"{"type":"user","message":{"content":"\u4f60\u597d"}}"#,
    )
    .unwrap();
    assert!(sessions::search_contents(&r, "你好").contains_key(ID));
}

#[cfg(unix)]
#[test]
fn distinct_directories_with_trailing_spaces_have_separate_project_buckets() {
    let tmp = tempfile::tempdir().unwrap();
    let r = roots(tmp.path());
    let one = tmp.path().join("repo");
    let two = tmp.path().join("repo ");
    fs::create_dir(&one).unwrap();
    fs::create_dir(&two).unwrap();
    let one = one.to_str().unwrap();
    let two = two.to_str().unwrap();
    assert_ne!(
        storage::normalize_dir_key(one),
        storage::normalize_dir_key(two)
    );
    let (a, _) = gemini::ensure_project_chats_dir(&r.gemini, one).unwrap();
    let (b, _) = gemini::ensure_project_chats_dir(&r.gemini, two).unwrap();
    assert_ne!(a, b);
    let marker = b.parent().unwrap().join(".project_root");
    fs::write(marker, format!("{two}\r\n")).unwrap();
    let mut resolver = gemini::ProjectResolver::load(&r);
    assert_eq!(
        resolver.resolve_for_file(&b.join("session-id.jsonl"), None, None),
        Some(gemini::restore_display_dir(two))
    );
}
