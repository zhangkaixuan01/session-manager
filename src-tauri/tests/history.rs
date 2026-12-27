use serde_json::{json, Value};
use session_manager::{
    convert,
    model::{ConvertArgs, Provider, RenameArgs},
    sessions,
    storage::{self, Roots},
    Backend,
};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

const ID: &str = "12345678-1234-4234-8234-123456789abc";
const OTHER: &str = "87654321-4321-4321-8321-cba987654321";
struct Fixture {
    _temp: TempDir,
    roots: Roots,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let roots = Roots {
            claude: temp.path().join("claude"),
            codex: temp.path().join("codex"),
            gemini: temp.path().join("gemini"),
            sqlite_home: None,
        };
        fs::create_dir_all(&roots.codex).unwrap();
        fs::create_dir_all(roots.gemini.join("tmp")).unwrap();
        Self { _temp: temp, roots }
    }
    fn claude(&self, id: &str, lines: &[Value]) -> PathBuf {
        let p = self
            .roots
            .claude
            .join("projects/test")
            .join(format!("{id}.jsonl"));
        storage::write_new(&p, lines).unwrap();
        p
    }
    fn codex(&self, lines: &[Value]) -> PathBuf {
        let p = self
            .roots
            .codex
            .join("sessions/2026/11/09")
            .join(format!("rollout-2026-11-09T00-00-00-{ID}.jsonl"));
        storage::write_new(&p, lines).unwrap();
        p
    }
    fn db(&self) -> rusqlite::Connection {
        let db = rusqlite::Connection::open(self.roots.codex.join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, first_user_message TEXT, model TEXT, future_column TEXT DEFAULT 'future');").unwrap();
        db
    }
}
fn user(id: &str, text: &str, ts: &str) -> Value {
    json!({"type":"user","sessionId":id,"cwd":"D:\\project","timestamp":ts,"message":{"role":"user","content":text}})
}
fn codex_meta() -> Value {
    json!({"type":"session_meta","payload":{"id":ID,"cwd":"D:\\project"},"timestamp":"2026-11-09T00:00:00Z"})
}
fn item(payload: Value) -> Value {
    json!({"type":"response_item","timestamp":"2026-11-09T00:00:01Z","payload":payload})
}
fn args(provider: Provider, p: &Path) -> ConvertArgs {
    ConvertArgs {
        provider_id: provider,
        content_revision: None,
        target_provider: None,
        source_path: p.to_string_lossy().into(),
        session_id: ID.into(),
        title: Some("测试标题".into()),
    }
}
fn hash(p: &Path) -> Vec<u8> {
    Sha256::digest(fs::read(p).unwrap()).to_vec()
}

const TS: &str = "2026-11-09T00:00:00Z";
#[test]
fn reject_malformed_record_in_conversion() {
    let f = Fixture::new();
    f.db();
    let src = f.claude(ID, &[user(ID, "first", TS)]);
    fs::write(
        &src,
        format!(
            "{}\n{}\n{}\n",
            user(ID, "first", TS),
            r#"{"type":"user","message":"missing""#,
            user(ID, "last", TS)
        ),
    )
    .unwrap();
    let before = hash(&src);
    let error = convert::convert(&f.roots, &args(Provider::Claude, &src)).unwrap_err();
    assert!(error.contains("第 2 行"));
    assert_eq!(before, hash(&src));
}
#[test]
fn refresh_picks_up_later_external_name() {
    let f = Fixture::new();
    let src=f.codex(&[codex_meta(),item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}))]);
    let db = f.db();
    db.execute("insert into threads(id,title,rollout_path,cwd,created_at,updated_at) values(?,?,?,'dir',1,1)",[ID,"init",src.to_str().unwrap()]).unwrap();
    let b = Backend::new(f.roots.clone());
    let res = b
        .rename(RenameArgs {
            provider_id: Provider::Codex,
            session_id: ID.into(),
            source_path: src.to_string_lossy().into(),
            new_title: "first".into(),
        })
        .unwrap();
    assert_eq!(res["dbUpdated"], true);
    db.execute(
        "update threads set title='external',updated_at=updated_at+5",
        [],
    )
    .unwrap();
    assert_eq!(session_manager::db::titles(&f.roots)[ID], "external");
    assert_eq!(
        b.list(Provider::Codex)[0].title.as_deref(),
        Some("external")
    );
    assert_eq!(
        Backend::new(f.roots.clone()).list(Provider::Codex)[0]
            .title
            .as_deref(),
        Some("external")
    );
}
#[test]
fn search_finds_tail_after_4000() {
    let f = Fixture::new();
    let p = f.claude(
        ID,
        &[user(ID, &format!("{} late-needle", "文".repeat(4200)), TS)],
    );
    assert!(sessions::preview(&p, Provider::Claude).unwrap().messages[0]
        .text
        .contains("late-needle"));
    assert!(sessions::search_contents(&f.roots, "late-needle").contains_key(ID));
}
#[test]
fn search_reaches_later_provider() {
    let f = Fixture::new();
    for n in 1..=120 {
        let id = format!("00000000-1234-4321-8000-{n:012}");
        f.claude(&id, &[user(&id, "common phrase", TS)]);
    }
    f.codex(&[codex_meta(),item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"common phrase unique123"}]}))]);
    let hits = sessions::search_contents(&f.roots, "common phrase");
    assert_eq!(hits.len(), 120);
    assert!(hits.contains_key(ID));
    let result =
        sessions::search_filtered(&f.roots, "common phrase", Some(Provider::Codex), "local")
            .unwrap();
    assert_eq!(result.hits.len(), 1);
    assert!(result.hits.contains_key(&format!("codex:{ID}")));
    assert!(sessions::search_contents(&f.roots, "unique123").contains_key(ID));
}
#[test]
fn search_ignores_discarded_branch() {
    let f = Fixture::new();
    let rec = |id: &str, parent: Option<&str>, text: &str| {
        let mut u = user(ID, text, TS);
        u["uuid"] = json!(id);
        u["parentUuid"] = json!(parent);
        u
    };
    let p = f.claude(
        ID,
        &[
            rec("a", None, "start"),
            rec("b", Some("a"), "discarded-text"),
            rec("c", Some("a"), "current"),
        ],
    );
    let preview = sessions::preview(&p, Provider::Claude).unwrap();
    assert!(preview
        .messages
        .iter()
        .all(|m| !m.text.contains("discarded-text")));
    assert!(sessions::search_contents(&f.roots, "discarded-text").is_empty());
}
#[test]
fn review_oversized_line_search_and_preview() {
    let f = Fixture::new();
    let p = f.claude(
        ID,
        &[
            user(ID, "begin", TS),
            json!({"type":"metadata","data":"a".repeat(2*1024*1024)}),
            user(ID, "tailmessage", TS),
        ],
    );
    assert!(sessions::search_contents(&f.roots, "tailmessage").contains_key(ID));
    assert!(sessions::preview(&p, Provider::Claude)
        .unwrap()
        .messages
        .iter()
        .any(|m| m.text == "tailmessage"));
    let p2 = p.with_file_name(format!("{OTHER}.jsonl"));
    fs::write(
        &p2,
        format!(
            "{}\n{}\n{}\n",
            user(OTHER, "begin", TS),
            json!({"type":"metadata","data":"a".repeat(8*1024*1024)}),
            user(OTHER, "tailmessage", TS)
        ),
    )
    .unwrap();
    let pv = sessions::preview(&p2, Provider::Claude).unwrap();
    assert!(pv.warning.is_some() && pv.messages.len() == 2 && pv.messages[1].text == "tailmessage");
}

#[test]
fn retry_only_failed_codex_databases() {
    let mut f = Fixture::new();
    let src = f.codex(&[codex_meta()]);
    let db = f.db();
    db.execute("insert into threads(id,title,rollout_path,cwd,created_at,updated_at) values(?,?,?,'d',1,1)",[ID,"old",src.to_str().unwrap()]).unwrap();
    let second = f.roots.codex.join("other");
    fs::create_dir_all(&second).unwrap();
    f.roots.sqlite_home = Some(second.clone());
    let path = second.join("state_5.sqlite");
    fs::copy(f.roots.codex.join("state_5.sqlite"), &path).unwrap();
    let alt = rusqlite::Connection::open(path).unwrap();
    alt.execute_batch("BEGIN IMMEDIATE").unwrap();
    let b = Backend::new(f.roots.clone());
    let res = b
        .rename(RenameArgs {
            provider_id: Provider::Codex,
            session_id: ID.into(),
            source_path: src.to_string_lossy().into(),
            new_title: "new".into(),
        })
        .unwrap();
    alt.execute_batch("ROLLBACK").unwrap();
    b.list(Provider::Codex);
    assert_eq!(res["dbUpdated"], false);
    assert_ne!(res["warnings"], json!([]));
    assert_eq!(
        alt.query_row("select title from threads", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "new"
    );
}

#[test]
fn search_spans_adjacent_text_blocks_without_escapes() {
    let f = Fixture::new();
    let p = f.claude(ID, &[json!({"type":"user","sessionId":ID,"cwd":"/demo","message":{"role":"user","content":[{"type":"text","text":"库存"},{"type":"text","text":"调整"}]}})]);
    let codex = f.codex(&[json!({"type":"session_meta","payload":{"id":ID,"cwd":"/demo"}}), item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"库存"},{"type":"input_text","text":"调整"}]}))]);
    for (provider, path) in [(Provider::Claude, p), (Provider::Codex, codex)] {
        assert_eq!(
            sessions::preview(&path, provider).unwrap().messages[0].text,
            "库存调整"
        );
        let result =
            sessions::search_filtered(&f.roots, "存调", Some(provider), "cross-block").unwrap();
        assert_eq!(result.hits.len(), 1);
    }
}

#[test]
fn abandoned_claude_branches_do_not_consume_preview_budget() {
    let f = Fixture::new();
    let mut rows = vec![
        json!({"type":"user","sessionId":ID,"uuid":"base","message":{"role":"user","content":"shared"}}),
    ];
    for i in 1..=502 {
        rows.push(json!({"type":"assistant","uuid":format!("msg{i}"),"parentUuid":"base","message":{"role":"assistant","content":format!("branch{i}")}}));
    }
    let path = f.claude(ID, &rows);
    for full in [true, false] {
        let pv = sessions::dialog(&path, Provider::Claude, full).unwrap();
        assert!(!pv.truncated);
        assert_eq!(pv.messages.len(), 2);
        assert_eq!(pv.messages[0].text, "shared");
        assert_eq!(pv.messages[1].text, "branch502");
    }
    assert!(sessions::search_contents(&f.roots, "branch501").is_empty());
}

#[test]
fn failed_scan_is_distinct_from_no_history_and_keeps_other_roots() {
    let f = Fixture::new();
    let b = Backend::new(f.roots.clone());
    let mut issues = storage::ScanIssues::default();
    assert!(b.list_checked(Provider::Codex, &mut issues).is_empty());
    assert_eq!(issues.count, 0);
    let path = f.codex(&[
        codex_meta(),
        item(json!({"type":"message","role":"user","content":"archived"})),
    ]);
    let archive = f.roots.codex.join("archived_sessions");
    fs::create_dir_all(&archive).unwrap();
    fs::rename(&path, archive.join(path.file_name().unwrap())).unwrap();
    let root = f.roots.codex.join("sessions");
    fs::remove_dir_all(&root).unwrap();
    fs::write(root, "not a directory").unwrap();
    assert_eq!(b.list_checked(Provider::Codex, &mut issues).len(), 1);
    assert!(issues.count > 0);
    assert!(issues.first.unwrap().contains("sessions"));
}
