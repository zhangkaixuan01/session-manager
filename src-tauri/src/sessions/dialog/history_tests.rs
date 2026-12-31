use super::*;
use crate::{
    model::FileArgs,
    storage::{self, Roots},
};
use serde_json::{json, Value};
use std::{fs, io::Write, path::PathBuf};

const ID: &str = "aabbccdd-1111-4111-8111-999999999999";
struct Fixture {
    _tmp: tempfile::TempDir,
    roots: Roots,
    path: PathBuf,
    provider: Provider,
}

impl Fixture {
    fn new(provider: Provider) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let roots = Roots {
            claude: tmp.path().join("c"),
            codex: tmp.path().join("x"),
            gemini: tmp.path().join("g"),
            sqlite_home: None,
        };
        let path = match provider {
            Provider::Claude => roots.claude.join(format!("projects/demo/{ID}.jsonl")),
            Provider::Codex => roots
                .codex
                .join(format!("sessions/rollout-test-{ID}.jsonl")),
            Provider::Gemini => roots
                .gemini
                .join("tmp/demo/chats/session-2026-01-01T00-00-aabbccdd.jsonl"),
        };
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        Self {
            _tmp: tmp,
            roots,
            path,
            provider,
        }
    }
    fn args(&self) -> FileArgs {
        FileArgs {
            provider_id: self.provider,
            session_id: ID.into(),
            source_path: self.path.to_string_lossy().into(),
            content_revision: Some(crate::sessions::content_revision(
                &fs::metadata(&self.path).unwrap(),
            )),
        }
    }
    fn row(&self, n: usize, role: &str, body: &str) -> Value {
        match self.provider {
            Provider::Claude => json!({"type":role,"sessionId":ID,"message":{"content":body}}),
            Provider::Codex => {
                json!({"type":"response_item","payload":{"type":"message","role":role,"content":body}})
            }
            Provider::Gemini => {
                json!({"type":if role=="assistant"{"gemini"}else{role},"id":format!("m{n}"),"content":body})
            }
        }
    }
    fn header(&self) -> Value {
        if self.provider == Provider::Codex {
            json!({"type":"session_meta","payload":{"id":ID}})
        } else {
            json!({"sessionId":ID})
        }
    }
    fn read(&self) -> Preview {
        self.args()
            .read_page(&self.roots, &PageRequest::default())
            .unwrap()
    }
    fn export(&self) -> String {
        let mut output = vec![];
        write_transcript(&self.roots, &self.args(), &mut output).unwrap();
        String::from_utf8(output).unwrap()
    }
}

#[test]
fn real_reader_reaches_the_end_beyond_the_old_raw_limit_including_zstd() {
    // One large fixture reused by the three readers. No model or CLI needed.
    for provider in [Provider::Claude, Provider::Codex, Provider::Gemini] {
        let mut f = Fixture::new(provider);
        let mut file = std::io::BufWriter::new(fs::File::create(&f.path).unwrap());
        writeln!(
            file,
            "{}\n{}",
            f.header(),
            f.row(1, "user", "early-question")
        )
        .unwrap();
        let tool =
            json!({"type":"function_call_output","output":"x".repeat(1024*1024)}).to_string();
        for _ in 0..65 {
            writeln!(file, "{tool}").unwrap();
        }
        writeln!(
            file,
            "{}\n{}",
            f.row(2, "user", "new-question"),
            f.row(3, "assistant", "verified-late-answer")
        )
        .unwrap();
        drop(file);
        let verify = |f: &Fixture| {
            let page = f.read();
            assert_eq!(page.warning, None);
            assert_eq!(page.messages.len(), 3);
            assert_eq!(page.messages.last().unwrap().text, "verified-late-answer");
            assert!(f.export().contains("verified-late-answer"));
            let last = latest_turn(&f.path, f.provider).unwrap();
            assert_eq!(last.messages[0].text, "new-question");
            assert_eq!(last.messages[1].text, "verified-late-answer");
            let hits = crate::sessions::search_filtered(
                &f.roots,
                "verified-late-answer",
                Some(provider),
                "local",
            )
            .unwrap();
            assert_eq!(hits.incomplete, 0);
            assert_eq!(hits.hits.len(), 1);
            let list = crate::Backend::new(f.roots.clone()).list(provider);
            assert_eq!(list[0].summary.as_deref(), Some("verified-late-answer"));
        };
        verify(&f);
        assert!(storage::strict_history(&f.path).is_err());
        if provider == Provider::Codex {
            let compressed = f.path.with_extension("jsonl.zst");
            zstd::stream::copy_encode(
                fs::File::open(&f.path).unwrap(),
                fs::File::create(&compressed).unwrap(),
                1,
            )
            .unwrap();
            fs::remove_file(&f.path).unwrap();
            f.path = compressed;
            verify(&f);
        }
    }
}

#[test]
fn pages_cover_all_text_and_refuse_cross_revision_stitching() {
    let f = Fixture::new(Provider::Codex);
    let mut rows = vec![f.header()];
    rows.extend((0..644).map(|n| f.row(n, "user", &format!("question-{n:04}"))));
    let huge = "中文🙂".repeat(131073);
    rows.push(f.row(700, "assistant", &huge));
    storage::write_new(&f.path, &rows).unwrap();
    let args = f.args();
    let mut page = f.read();
    let revision = page.page.as_ref().unwrap().revision.clone();
    let mut actual = Vec::new();
    loop {
        let meta = page.page.unwrap();
        assert!(meta.split);
        assert_eq!(
            meta.continues_after,
            meta.end > 644 && meta.end < meta.total
        );
        for index in 0..page.messages.len() {
            assert_eq!(
                meta.continuations.contains(&index),
                meta.start + index > 644
            );
        }
        assert_eq!(meta.end - meta.start, page.messages.len());
        assert!(page.messages.iter().map(|m| m.text.len()).sum::<usize>() <= 256 * 1024);
        actual.extend(page.messages.into_iter().rev().map(|m| m.text));
        if meta.start == 0 {
            break;
        }
        page = args
            .read_page(
                &f.roots,
                &PageRequest {
                    before: Some(meta.start),
                    revision: Some(revision.clone()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(page.page.as_ref().unwrap().end, meta.start);
    }
    actual.reverse();
    assert_eq!(
        actual[..644],
        (0..644)
            .map(|n| format!("question-{n:04}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(actual[644..].concat(), huge);
    let page = args
        .read_page(
            &f.roots,
            &PageRequest {
                keyword: Some("QUESTION-0120".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(page.messages.iter().any(|m| m.text == "question-0120"));
    let next = args
        .read_page(
            &f.roots,
            &PageRequest {
                after: Some(page.page.unwrap().end),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(next.messages.first().unwrap().text, "question-0133");
    storage::append(&f.path, &f.row(710, "user", "latest")).unwrap();
    assert!(args
        .read_page(
            &f.roots,
            &PageRequest {
                before: Some(100),
                revision: Some(revision),
                ..Default::default()
            }
        )
        .is_err());
    assert!(write_transcript(&f.roots, &args, &mut vec![]).is_err());
    assert_eq!(f.read().messages.last().unwrap().text, "latest");
}

#[test]
fn append_rollback_partial_rows_and_prefix_rewrites_are_distinguished() {
    let f = Fixture::new(Provider::Codex);
    storage::write_new(
        &f.path,
        &[
            f.header(),
            f.row(1, "user", "keep"),
            f.row(2, "user", "remove"),
            f.row(3, "assistant", "also removed"),
        ],
    )
    .unwrap();
    assert_eq!(f.read().messages.len(), 3);
    storage::append(
        &f.path,
        &json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
    )
    .unwrap();
    assert_eq!(f.read().messages.len(), 1);
    assert!(!f.export().contains("remove"));
    let replacement = format!(
        "{}\n{}\n{}\n",
        f.header(),
        f.row(1, "user", "changed"),
        f.row(2, "assistant", &"y".repeat(2000))
    );
    fs::write(&f.path, replacement).unwrap();
    assert_eq!(f.read().messages[0].text, "changed");
    let line = f.row(3, "user", "finished").to_string();
    let mut file = fs::OpenOptions::new().append(true).open(&f.path).unwrap();
    write!(file, "{}", &line[..15]).unwrap();
    assert!(f.read().warning.is_some());
    assert!(write_transcript(&f.roots, &f.args(), &mut vec![]).is_err());
    writeln!(file, "{}", &line[15..]).unwrap();
    let repaired = f.read();
    assert_eq!(repaired.warning, None);
    assert_eq!(repaired.messages.last().unwrap().text, "finished");
}

#[test]
fn compaction_tracks_verified_parents_and_forward_segments_without_resurrecting_forks() {
    let f = Fixture::new(Provider::Claude);
    let row = |id: &str, parent: &str| json!({"uuid":id,"type":"user","parentUuid":parent,"sessionId":ID,"message":{"content":id}});
    let rows = vec![
        json!({"uuid":"base","type":"user","parentUuid":null,"sessionId":ID,"message":{"content":"original-question"}}),
        row("dead-branch", "base"),
        row("a", "base"),
        json!({"uuid":"b","type":"system","subtype":"compact_boundary","sessionId":ID,"logicalParentUuid":"a","parentUuid":null}),
        row("c", "b"),
        row("d", "c"),
        json!({"uuid":"e","type":"system","subtype":"compact_boundary","sessionId":ID,"logicalParentUuid":"g","parentUuid":null,
            "compactMetadata":{"preservedSegment":{"headUuid":"c","anchorUuid":"f","tailUuid":"g"}}}),
        json!({"uuid":"f","type":"user","sessionId":ID,"parentUuid":"e","isCompactSummary":true,"message":{"content":"summary"}}),
        json!({"uuid":"g","type":"attachment","sessionId":ID,"parentUuid":"f"}),
        row("h", "g"),
    ];
    storage::write_new(&f.path, &rows).unwrap();
    let p = f.read();
    assert_eq!(p.warning, None);
    assert_eq!(
        p.messages
            .iter()
            .map(|m| m.text.as_str())
            .collect::<Vec<_>>(),
        ["original-question", "a", "c", "d", "h"]
    );
    assert!(f.export().contains("original-question"));
    assert!(crate::sessions::search_contents(&f.roots, "original-question").contains_key(ID));
    assert!(!f.export().contains("dead-branch"));
    storage::append(
        &f.path,
        &json!({"uuid":"i","type":"user","sessionId":ID,"parentUuid":null,
            "logicalParentUuid":"h","message":{"content":"fresh root"}}),
    )
    .unwrap();
    assert_eq!(f.read().messages.len(), 1);
}

#[test]
fn search_navigation_includes_matches_at_chunk_boundaries_and_supports_a_jump_to_latest() {
    let f = Fixture::new(Provider::Codex);
    let edge = format!("{}跨页命中{}", "x".repeat(256 * 1024 - 4), "y".repeat(128));
    let mut rows = vec![
        f.header(),
        f.row(0, "user", "跨页命中"),
        f.row(1, "assistant", &edge),
    ];
    rows.extend((2..180).map(|n| f.row(n, "user", &format!("user-{n}"))));
    storage::write_new(&f.path, &rows).unwrap();
    let request = || PageRequest {
        keyword: Some("跨页命中".into()),
        ..Default::default()
    };
    let read = |r: PageRequest| f.args().read_page(&f.roots, &r).unwrap();
    let page = read(request());
    assert!(page.messages.first().unwrap().text.starts_with("跨页命中"));
    assert_eq!(page.page.unwrap().previous_match, Some(0));
    let top = read(PageRequest {
        after: Some(0),
        ..request()
    });
    assert_eq!(top.page.unwrap().next_match, Some(2));
    let end = read(PageRequest {
        latest: Some(true),
        ..request()
    });
    assert_eq!(end.messages.last().unwrap().text, "user-179");
    assert_eq!(end.page.unwrap().previous_match, Some(2));
}

#[test]
fn gemini_patches_rewind_and_reorder_change_previously_cached_history() {
    let f = Fixture::new(Provider::Gemini);
    storage::write_new(
        &f.path,
        &[
            f.header(),
            f.row(1, "user", "first"),
            f.row(2, "assistant", "second"),
            f.row(3, "user", "pending"),
        ],
    )
    .unwrap();
    assert_eq!(f.read().messages.len(), 3);
    storage::append(
        &f.path,
        &json!({"$patch":{"id":"m2","content":"corrected"}}),
    )
    .unwrap();
    storage::append(&f.path, &json!({"$rewindTo":"m3"})).unwrap();
    let page = f.read();
    assert_eq!(page.messages.len(), 2);
    assert_eq!(page.messages[1].text, "corrected");
    storage::append(&f.path, &json!({"$patch":{"orderIds":["m2","m1"]}})).unwrap();
    assert_eq!(f.read().messages[0].text, "corrected");
}

#[test]
fn a_replayed_segment_requires_the_matching_compact_summary() {
    for valid in [true, false] {
        let f = Fixture::new(Provider::Claude);
        let rows = vec![
            json!({"uuid":"a","sessionId":ID,"type":"user","parentUuid":null,"message":{"content":"before"}}),
            json!({"uuid":"b","sessionId":ID,"type":"system","subtype":"compact_boundary","parentUuid":null,"logicalParentUuid":"e",
                   "compactMetadata":{"preservedSegment":{"headUuid":"d","anchorUuid":"c","tailUuid":"e"}}}),
            json!({"uuid":"c","sessionId":ID,"type":"user","parentUuid":"b","isMeta":true,"isCompactSummary":valid,"message":{"content":"summary"}}),
            json!({"uuid":"d","sessionId":ID,"type":"assistant","parentUuid":"c","message":{"content":"retained"}}),
            json!({"uuid":"e","sessionId":ID,"type":"attachment","parentUuid":"d"}),
            json!({"uuid":"f","sessionId":ID,"type":"user","parentUuid":"e","message":{"content":"after"}}),
        ];
        storage::write_new(&f.path, &rows).unwrap();
        let p = f.read();
        assert_eq!(p.warning.is_none(), valid);
        assert_eq!(p.messages.iter().any(|m| m.text == "before"), valid);
        assert_eq!(p.messages.last().unwrap().text, "after");
    }
}

#[test]
fn header_only_first_paint_never_caches_a_partial_or_withdrawn_excerpt() {
    let mut f = Fixture::new(Provider::Codex);
    f.path = f.path.with_extension("jsonl.zst");
    let source = [
        f.header(),
        f.row(1, "user", "withdrawn"),
        json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
        f.row(2, "user", "verified"),
    ]
    .into_iter()
    .map(|v| v.to_string())
    .collect::<Vec<_>>()
    .join("\n");
    fs::write(
        &f.path,
        zstd::stream::encode_all(source.as_bytes(), 1).unwrap(),
    )
    .unwrap();
    let backend = crate::Backend::new(f.roots.clone());
    let (initial, pending) =
        backend.list_initial(Provider::Codex, &mut storage::ScanIssues::default());
    assert!(pending);
    assert_eq!(initial[0].summary, None);
    assert_ne!(initial[0].title.as_deref(), Some("withdrawn"));
    assert_eq!(
        backend.list(Provider::Codex)[0].summary.as_deref(),
        Some("verified")
    );
    let (again, pending) =
        backend.list_initial(Provider::Codex, &mut storage::ScanIssues::default());
    assert!(!pending);
    assert_eq!(again[0].summary.as_deref(), Some("verified"));
}

#[test]
fn codex_keeps_multiline_requests_and_assistant_markdown_in_search_and_export() {
    let f = Fixture::new(Provider::Codex);
    let request =
        "# Context from my IDE setup:\n## My request for Codex: first\n  keep-second\n\nthird";
    storage::write_new(
        &f.path,
        &[
            f.header(),
            f.row(0, "user", "# AGENTS.md injected rules"),
            f.row(1, "user", request),
            f.row(2, "assistant", "# AGENTS.md\n\nkeep-model-answer"),
        ],
    )
    .unwrap();
    let view = f.read();
    assert_eq!(view.messages.len(), 2);
    assert_eq!(view.messages[0].text, "first\n  keep-second\n\nthird");
    for word in ["keep-second", "keep-model-answer"] {
        assert!(f.export().contains(word));
        assert_eq!(crate::sessions::search_contents(&f.roots, word).len(), 1);
    }
}

#[test]
fn compacted_context_is_fallback_only_and_never_fresh_reply_evidence() {
    let f = Fixture::new(Provider::Codex);
    let compacted = json!({"type":"compacted","payload":{"replacement_history":[
        {"type":"message","role":"user","content":"before-question"},
        {"type":"message","role":"assistant","content":"before-answer"},
        {"type":"message","role":"user","content":"remove-question"},
        {"type":"message","role":"assistant","content":"remove-answer"}
    ]}});
    storage::write_new(&f.path, &[f.header(), compacted.clone()]).unwrap();
    assert_eq!(f.read().messages.len(), 4);
    assert!(f.read().page.unwrap().recovered);
    assert!(f
        .args()
        .read_latest_turn(&f.roots)
        .unwrap()
        .messages
        .is_empty());
    assert_eq!(
        crate::sessions::search_contents(&f.roots, "before-answer").len(),
        1
    );
    storage::append(
        &f.path,
        &json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
    )
    .unwrap();
    storage::append(&f.path, &f.row(6, "user", "next")).unwrap();
    storage::append(&f.path, &compacted).unwrap();
    storage::append(&f.path, &f.row(7, "assistant", "after")).unwrap();
    let view = f.read();
    assert_eq!(
        view.messages
            .iter()
            .map(|m| m.text.as_str())
            .collect::<Vec<_>>(),
        ["before-question", "before-answer", "next", "after"]
    );
    assert!(!f.export().contains("remove-answer"));
    assert_eq!(
        f.args().read_latest_turn(&f.roots).unwrap().messages.len(),
        2
    );
}

#[test]
fn sidebar_summary_skips_internal_records_and_recovers_buried_answers() {
    for provider in [Provider::Claude, Provider::Codex, Provider::Gemini] {
        let f = Fixture::new(provider);
        let mut rows = vec![
            f.header(),
            f.row(1, "user", "question"),
            f.row(2, "assistant", "old"),
        ];
        if provider != Provider::Gemini {
            rows.extend((0..50).map(|_| json!({"type":"progress"})));
        }
        rows.push(f.row(3, "assistant", "latest reply"));
        if provider == Provider::Gemini {
            rows.push(f.row(4, "user", "/quit"));
        } else {
            rows.push(json!({"type":"progress","data":"z".repeat(270_000)}));
            rows.push(json!({"type":"user","isCompactSummary":true,"message":{"content":"internal summary"}}));
        }
        storage::write_new(&f.path, &rows).unwrap();
        let b = crate::Backend::new(f.roots.clone());
        let list = b.list(provider);
        assert_eq!(
            list[0].summary.as_deref(),
            Some("latest reply"),
            "{provider:?}"
        );
        assert_eq!(f.read().messages.last().unwrap().text, "latest reply");
    }
}

#[test]
fn a_cancelled_read_does_not_publish_an_incomplete_index() {
    let f = Fixture::new(Provider::Codex);
    let mut rows = vec![f.header()];
    rows.extend((0..256).map(|n| f.row(n, "user", &format!("message-{n}"))));
    storage::write_new(&f.path, &rows).unwrap();
    let calls = std::cell::Cell::new(0);
    let cancelled = f
        .args()
        .read_page_checked(&f.roots, &PageRequest::default(), &|| {
            calls.set(calls.get() + 1);
            if calls.get() > 20 {
                Err("cancelled".into())
            } else {
                Ok(())
            }
        });
    assert_eq!(cancelled.err().as_deref(), Some("cancelled"));
    let page = f.read();
    assert_eq!(page.page.unwrap().total, 256);
    assert_eq!(page.messages.last().unwrap().text, "message-255");
}

#[test]
fn fully_withdrawn_compacted_history_is_not_recovered_again() {
    let f = Fixture::new(Provider::Codex);
    let compacted = json!({"type":"compacted","payload":{"replacement_history":[
        {"type":"message","role":"user","content":"withdrawn"},
        {"type":"message","role":"assistant","content":"withdrawn answer"}
    ]}});
    storage::write_new(
        &f.path,
        &[
            f.header(),
            compacted.clone(),
            json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
            compacted,
            f.row(7, "user", "new request"),
        ],
    )
    .unwrap();
    let page = f.read();
    assert!(!page.page.unwrap().recovered);
    assert_eq!(page.messages.len(), 1);
    assert_eq!(page.messages[0].text, "new request");
}
