use serde_json::{json, Value};
use session_manager::{
    convert,
    model::{ConvertArgs, FileArgs, Provider, RenameArgs},
    sessions,
    storage::{self, Roots},
    Backend,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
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

#[test]
fn claude_titles_live_pinning_cache_and_append_only_rename() {
    let f = Fixture::new();
    let p = f.claude(
        ID,
        &[
            user(ID, "真实提问", "2026-11-08T00:00:00Z"),
            json!({"type":"ai-title","aiTitle":"自动标题"}),
            json!({"type":"custom-title","customTitle":"手动标题"}),
        ],
    );
    f.claude(OTHER, &[user(OTHER, "较新会话", "2026-11-09T00:00:00Z")]);
    fs::create_dir_all(f.roots.claude.join("sessions")).unwrap();
    fs::write(
        f.roots.claude.join("sessions/live.json"),
        json!({"sessionId":ID,"pid":std::process::id()}).to_string(),
    )
    .unwrap();
    let original = fs::read(&p).unwrap();
    let b = Backend::new(f.roots.clone());
    let list = b.list(Provider::Claude);
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].session_id, ID);
    assert!(list[0].running);
    assert_eq!(list[0].title.as_deref(), Some("手动标题"));
    b.rename(RenameArgs {
        provider_id: Provider::Claude,
        source_path: p.to_string_lossy().into(),
        session_id: ID.into(),
        new_title: "改名成功".into(),
    })
    .unwrap();
    assert!(fs::read(&p).unwrap().starts_with(&original));
    assert_eq!(
        b.list(Provider::Claude)[0].title.as_deref(),
        Some("改名成功")
    );
    fs::remove_file(f.roots.claude.join("sessions/live.json")).unwrap();
    assert_eq!(b.list(Provider::Claude)[0].session_id, OTHER);
}
#[test]
fn paths_and_ids_are_validated_before_mutation() {
    let f = Fixture::new();
    let p = f.claude(ID, &[user(ID, "hello", "2026-11-09T00:00:00Z")]);
    let before = hash(&p);
    assert!(f
        .roots
        .verify(Provider::Claude, &p.to_string_lossy(), Some(OTHER))
        .is_err());
    assert!(f
        .roots
        .verify(Provider::Codex, &p.to_string_lossy(), None)
        .is_err());
    let outside = f._temp.path().join(format!("{ID}.jsonl"));
    fs::copy(&p, &outside).unwrap();
    assert!(f
        .roots
        .verify(Provider::Claude, &outside.to_string_lossy(), Some(ID))
        .is_err());
    let b = Backend::new(f.roots.clone());
    assert!(b
        .rename(RenameArgs {
            provider_id: Provider::Claude,
            source_path: p.to_string_lossy().into(),
            session_id: ID.into(),
            new_title: "bad\ntitle".into()
        })
        .is_err());
    assert!(b
        .delete(FileArgs {
            session_id: ID.to_owned(),
            content_revision: Some(session_manager::sessions::content_revision(
                &fs::metadata(&p).unwrap()
            )),
            provider_id: Provider::Claude,
            source_path: outside.to_string_lossy().into()
        })
        .is_err());
    assert_eq!(before, hash(&p));
}
#[test]
fn codex_titles_compression_and_database_rename() {
    let f = Fixture::new();
    let p=f.codex(&[codex_meta(),item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md rules"}]})),item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"真实提问"}]}))]);
    let db = f.db();
    db.execute("INSERT INTO threads(id,title,rollout_path,cwd,created_at,updated_at,first_user_message) VALUES (?1,'数据库标题',?2,'cwd',1,2000000000,'真实提问')",rusqlite::params![ID,p.to_string_lossy()]).unwrap();
    storage::append(
        &f.roots.codex.join("session_index.jsonl"),
        &json!({"id":ID,"thread_name":"旧标题","updated_at":"2026-01-01T00:00:00Z"}),
    )
    .unwrap();
    let zst = PathBuf::from(format!("{}.zst", p.display()));
    fs::write(
        &zst,
        zstd::encode_all(fs::read(&p).unwrap().as_slice(), 1).unwrap(),
    )
    .unwrap();
    let b = Backend::new(f.roots.clone());
    let list = b.list(Provider::Codex);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].title.as_deref(), Some("数据库标题"));
    fs::remove_file(&p).unwrap();
    let list = b.list(Provider::Codex);
    assert_eq!(list.len(), 1);
    assert!(list[0].source_path.ends_with(".zst"));
    b.rename(RenameArgs {
        provider_id: Provider::Codex,
        source_path: zst.to_string_lossy().into(),
        session_id: ID.into(),
        new_title: "索引数据库一致".into(),
    })
    .unwrap();
    let title: String = db
        .query_row("SELECT title FROM threads WHERE id=?1", [ID], |r| r.get(0))
        .unwrap();
    assert_eq!(title, "索引数据库一致");
    assert_eq!(
        b.list(Provider::Codex)[0].title.as_deref(),
        Some("索引数据库一致")
    );
    assert_eq!(
        sessions::preview(&zst, Provider::Codex).unwrap().messages[0].text,
        "真实提问"
    );
}
#[test]
fn preview_merges_fragments_filters_injection_and_caps_messages() {
    let f = Fixture::new();
    let mut lines = vec![user(
        ID,
        "<local-command-stdout>ignore",
        "2026-11-09T00:00:00Z",
    )];
    for text in ["答案一", "答案二"] {
        lines.push(json!({"type":"assistant","message":{"id":"msg_same","role":"assistant","content":[{"type":"text","text":text}]}}));
    }
    lines.push(user(
        ID,
        "<system-reminder>hidden</system-reminder>真实问题",
        "2026-11-09T00:00:00Z",
    ));
    let short = f.claude(OTHER, &lines);
    let short_preview = sessions::preview(&short, Provider::Claude).unwrap();
    assert_eq!(short_preview.messages[0].text, "答案一\n答案二");
    assert_eq!(short_preview.messages[1].text, "真实问题");
    assert!(!short_preview.truncated);

    for i in 0..510 {
        lines.push(user(ID, &format!("line {i}"), "2026-11-09T00:00:00Z"));
    }
    let p = f.claude(ID, &lines);
    let preview = sessions::preview(&p, Provider::Claude).unwrap();
    assert_eq!(preview.messages.len(), 500);
    assert!(preview.truncated);
    assert_eq!(preview.messages[0].text, "line 10");
    assert_eq!(preview.messages[499].text, "line 509");
}
#[test]
fn claude_to_codex_preserves_source_mixed_content_and_registers() {
    let f = Fixture::new();
    let db = f.db();
    fs::write(
        f.roots.codex.join("config.toml"),
        "model = 'configured-codex-model'\n",
    )
    .unwrap();
    let p=f.claude(ID,&[user(ID,"开始","2026-11-09T00:00:00Z"),json!({"type":"assistant","message":{"role":"assistant","model":"claude-model","content":[{"type":"text","text":"准备调用"},{"type":"thinking","thinking":"secret"},{"type":"tool_use","id":"call_1","name":"shell","input":{"cmd":"echo hi"}}]}}),json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call_1","content":"hi"},{"type":"text","text":"继续操作"}]}})]);
    let before = hash(&p);
    let result = convert::convert(&f.roots, &args(Provider::Claude, &p)).unwrap();
    assert_eq!(result["ok"], true);
    assert_eq!(before, hash(&p));
    let id = result["newSessionId"].as_str().unwrap();
    assert_ne!(id, ID);
    let (path, model): (String, String) = db
        .query_row(
            "SELECT rollout_path,model FROM threads WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(model, "configured-codex-model");
    let records = storage::history(Path::new(&path)).unwrap();
    let text = records
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(text.contains("继续操作"));
    assert!(text.contains("准备调用"));
    assert!(text.contains("function_call_output"));
    assert!(!text.contains("secret"));
    for (i, row) in records.iter().enumerate() {
        assert_eq!(row["ordinal"], i);
    }
    let again = convert::convert(&f.roots, &args(Provider::Claude, &p)).unwrap();
    assert_ne!(again["newSessionId"], result["newSessionId"]);
}
#[test]
fn codex_to_claude_pairs_tools_keeps_orphans_and_builds_parent_chain() {
    let f = Fixture::new();
    let p=f.codex(&[codex_meta(),item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"开始"}]})),item(json!({"type":"function_call","call_id":"a","name":"shell","arguments":"{}"})),item(json!({"type":"function_call","call_id":"b","name":"shell","arguments":"{}"})),item(json!({"type":"function_call_output","call_id":"b","output":"b result"})),item(json!({"type":"function_call_output","call_id":"a","output":"a result"})),item(json!({"type":"function_call_output","call_id":"orphan","output":"保留孤立结果"})),item(json!({"type":"custom_tool_call","call_id":"missing","name":"patch","input":"raw script"})),item(json!({"type":"reasoning","encrypted_content":"secret"}))]);
    let before = hash(&p);
    let result = convert::convert(&f.roots, &args(Provider::Codex, &p)).unwrap();
    assert_eq!(before, hash(&p));
    let id = result["newSessionId"].as_str().unwrap();
    let files = storage::files(&f.roots.claude.join("projects"));
    let path = files
        .iter()
        .find(|p| p.file_name().unwrap().to_string_lossy() == format!("{id}.jsonl"))
        .unwrap();
    let records = storage::history(path).unwrap();
    let mut parent = Value::Null;
    for (i, r) in records
        .iter()
        .enumerate()
        .filter(|(_, r)| r.get("message").is_some())
    {
        assert_eq!(r["parentUuid"], parent);
        parent = r["uuid"].clone();
        if r["type"] == "assistant" {
            assert!(r["message"]["id"].as_str().unwrap().starts_with("msg_"));
            for call in r["message"]["content"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|b| b["type"] == "tool_use")
            {
                assert!(records[i + 1]["message"]["content"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|o| o["tool_use_id"] == call["id"]));
            }
        }
    }
    let text = fs::read_to_string(path).unwrap();
    assert!(text.contains("保留孤立结果"));
    assert!(text.contains("a result"));
    assert!(text.contains("b result"));
    assert!(!text.contains("secret"));
    assert!(text.ends_with('\n'));
    assert!(!result["warnings"].as_array().unwrap().is_empty());
}
#[test]
fn conversion_rolls_back_copy_when_database_is_locked() {
    let f = Fixture::new();
    let db = f.db();
    let p = f.claude(ID, &[user(ID, "开始", "2026-11-09T00:00:00Z")]);
    let before = hash(&p);
    db.execute_batch("BEGIN EXCLUSIVE").unwrap();
    let result = convert::convert(&f.roots, &args(Provider::Claude, &p));
    assert!(result.is_err());
    assert_eq!(before, hash(&p));
    assert!(storage::files(&f.roots.codex.join("sessions")).is_empty());
    db.execute_batch("ROLLBACK").unwrap();
}
#[test]
fn index_without_trailing_newline_and_url_allowlist() {
    let f = Fixture::new();
    let p = f.roots.codex.join("session_index.jsonl");
    fs::write(&p, "{\"id\":\"one\"}").unwrap();
    storage::append(&p, &json!({"id":"two"})).unwrap();
    assert_eq!(storage::history(&p).unwrap().len(), 2);
    assert!(session_manager::release_url(
        "https://github.com/zhangkaixuan01/session-manager/releases/tag/v0.2.0"
    ));
    for url in [
        "file:///C:/Windows",
        "https://github.com.evil.test/zhangkaixuan01/session-manager/releases/latest",
        "https://github.com/other/repo/releases/latest",
        "https://evil@github.com/zhangkaixuan01/session-manager/releases/latest",
    ] {
        assert!(!session_manager::release_url(url));
    }
}
#[test]
fn oversized_decompressed_lines_fail_before_conversion() {
    let f = Fixture::new();
    let p = f.codex(&[codex_meta()]);
    fs::write(&p, "x".repeat(8 * 1024 * 1024 + 1)).unwrap();
    let zst = PathBuf::from(format!("{}.zst", p.display()));
    fs::write(
        &zst,
        zstd::encode_all(fs::read(p).unwrap().as_slice(), 1).unwrap(),
    )
    .unwrap();
    assert!(storage::history(&zst).is_err());
}
#[test]
fn title_refresh_does_not_keep_deleted_index_entries() {
    let f = Fixture::new();
    f.codex(&[
        codex_meta(),
        item(json!({"type":"message","role":"user","content":"原提问"})),
    ]);
    let index = f.roots.codex.join("session_index.jsonl");
    storage::append(
        &index,
        &json!({"id":ID,"thread_name":"自定义","updated_at":"2026-11-09T00:00:00Z"}),
    )
    .unwrap();
    let mut cache = sessions::Cache::default();
    assert_eq!(
        sessions::scan(&f.roots, Provider::Codex, &mut cache, &HashMap::new())[0]
            .title
            .as_deref(),
        Some("自定义")
    );
    fs::write(index, "").unwrap();
    assert_eq!(
        sessions::scan(&f.roots, Provider::Codex, &mut cache, &HashMap::new())[0]
            .title
            .as_deref(),
        Some("原提问")
    );
}

#[test]
fn relative_sqlite_config_and_pending_rename_retry() {
    let f = Fixture::new();
    fs::write(
        f.roots.codex.join("config.toml"),
        "sqlite_home = 'custom-db'\n",
    )
    .unwrap();
    assert!(f
        .roots
        .db_paths()
        .contains(&f.roots.codex.join("custom-db/state_5.sqlite")));
    let p = f.codex(&[
        codex_meta(),
        item(json!({"type":"message","role":"user","content":"hello"})),
    ]);
    let db = f.db();
    db.execute("INSERT INTO threads(id,title,rollout_path,cwd,created_at,updated_at) VALUES (?1,'old',?2,'cwd',1,1)", rusqlite::params![ID,p.to_string_lossy()]).unwrap();
    db.execute_batch("BEGIN EXCLUSIVE").unwrap();
    let backend = Backend::new(f.roots.clone());
    let result = backend
        .rename(RenameArgs {
            provider_id: Provider::Codex,
            source_path: p.to_string_lossy().into(),
            session_id: ID.into(),
            new_title: "new".into(),
        })
        .unwrap();
    assert_eq!(result["dbUpdated"], false);
    assert!(!result["warnings"].as_array().unwrap().is_empty());
    db.execute_batch("ROLLBACK").unwrap();
    assert_eq!(
        backend.list(Provider::Codex)[0].title.as_deref(),
        Some("new")
    );
    let title: String = db
        .query_row("SELECT title FROM threads WHERE id=?1", [ID], |r| r.get(0))
        .unwrap();
    assert_eq!(title, "new");
}

#[cfg(target_os = "windows")]
#[test]
#[ignore = "requires a desktop recycle bin; run explicitly on Windows"]
fn recycle_bin_roundtrip_restores_session_and_sidecar() {
    let f = Fixture::new();
    let p = f.claude(
        ID,
        &[user(ID, "disposable fixture", "2026-11-09T00:00:00Z")],
    );
    let sidecar = p.with_extension("");
    fs::create_dir_all(&sidecar).unwrap();
    fs::write(sidecar.join("fixture.txt"), "fixture").unwrap();
    let before = hash(&p);
    let backend = Backend::new(f.roots.clone());
    let result = backend
        .delete(FileArgs {
            session_id: ID.to_owned(),
            content_revision: Some(session_manager::sessions::content_revision(
                &fs::metadata(&p).unwrap(),
            )),
            provider_id: Provider::Claude,
            source_path: p.to_string_lossy().into(),
        })
        .unwrap();
    assert_eq!(result["extraTrashed"], 1);
    assert!(!p.exists());
    assert!(!sidecar.exists());
    let items: Vec<_> = trash::os_limited::list()
        .unwrap()
        .into_iter()
        .filter(|item| {
            // Compare paths, not strings with mixed Windows separators.
            item.original_parent.canonicalize().ok() == p.parent().unwrap().canonicalize().ok()
                && (item.name == p.file_name().unwrap()
                    || item.name == sidecar.file_name().unwrap())
        })
        .collect();
    assert_eq!(items.len(), 2);
    trash::os_limited::restore_all(items).unwrap();
    assert_eq!(before, hash(&p));
    assert_eq!(
        fs::read_to_string(sidecar.join("fixture.txt")).unwrap(),
        "fixture"
    );
}

#[test]
fn claude_custom_title_survives_large_trailing_output_and_disk_cache_roundtrip() {
    let f = Fixture::new();
    let big = "x".repeat(300 * 1024);
    let p = f.claude(
        ID,
        &[
            user(ID, "初始提问", "2026-11-09T00:00:00Z"),
            json!({"type":"custom-title","customTitle":"持久标题","sessionId":ID}),
            user(ID, &big, "2026-11-09T00:01:00Z"),
            user(ID, "最新提问", "2026-11-09T00:02:00Z"),
        ],
    );
    let cache_dir = f.roots.claude.join("test-cache");
    let b = Backend::with_cache_dir(f.roots.clone(), &cache_dir);
    let list = b.list(Provider::Claude);
    assert_eq!(list[0].title.as_deref(), Some("持久标题"));
    assert!(cache_dir.join("claude-scan-cache-v1.json").is_file());

    // Reloading a brand-new Backend from disk cache hits the persisted entry immediately
    let b_reloaded = Backend::with_cache_dir(f.roots.clone(), &cache_dir);
    let cached_list = b_reloaded.list(Provider::Claude);
    assert_eq!(cached_list[0].title.as_deref(), Some("持久标题"));

    // Repeated cross-engine conversion strips stacked `⟲自...` suffixes cleanly
    let db = f.db();
    let _ = db;
    let to_codex = convert::convert(
        &f.roots,
        &ConvertArgs {
            provider_id: Provider::Claude,
            content_revision: None,
            target_provider: None,
            source_path: p.to_string_lossy().into(),
            session_id: ID.into(),
            title: Some("持久标题 ⟲自Codex".into()),
        },
    )
    .unwrap();
    assert_eq!(to_codex["newTitle"], "持久标题 ⟲自Claude");
}

#[test]
fn claude_active_branch_prunes_dead_forks_and_syncs_codex_name_and_legacy_mode() {
    let f = Fixture::new();
    let db = f.db();
    db.execute_batch(
        "ALTER TABLE threads ADD COLUMN name TEXT; ALTER TABLE threads ADD COLUMN history_mode TEXT DEFAULT 'legacy'; ALTER TABLE threads ADD COLUMN sandbox_policy TEXT DEFAULT '';",
    )
    .unwrap();

    let p = f.claude(
        ID,
        &[
            json!({"type":"mode","sessionId":ID}),
            json!({"type":"user","uuid":"u1","parentUuid":null,"sessionId":ID,"cwd":"D:\\project","timestamp":"2026-11-09T00:00:00Z","message":{"role":"user","content":"主线提问"}}),
            json!({"type":"assistant","uuid":"u_dead","parentUuid":"u1","sessionId":ID,"cwd":"D:\\project","timestamp":"2026-11-09T00:00:01Z","message":{"role":"assistant","content":"已废弃分支回答"}}),
            json!({"type":"attachment","uuid":"u_att","parentUuid":"u1","sessionId":ID,"cwd":"D:\\project"}),
            json!({"type":"assistant","uuid":"u2","parentUuid":"u_att","sessionId":ID,"cwd":"D:\\project","timestamp":"2026-11-09T00:00:02Z","message":{"role":"assistant","content":"生效分支回答"}}),
        ],
    );

    let res = convert::convert(&f.roots, &args(Provider::Claude, &p)).unwrap();
    let new_id = res["newSessionId"].as_str().unwrap();
    // Codex copies use time-ordered UUIDv7 (version nibble '7').
    assert_eq!(new_id.chars().nth(14), Some('7'));

    let (rollout_path, db_name, history_mode, sandbox): (String, String, String, String) = db
        .query_row(
            "SELECT rollout_path, name, history_mode, sandbox_policy FROM threads WHERE id=?1",
            [new_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert!(db_name.contains("测试标题"));
    assert_eq!(history_mode, "legacy");
    assert!(sandbox.contains("workspace-write"));

    let converted_body = fs::read_to_string(&rollout_path).unwrap();
    assert!(converted_body.contains("生效分支回答"));
    assert!(!converted_body.contains("已废弃分支回答"));

    // Verify renaming updates both `title` and `name` in Codex SQLite.
    let b = Backend::new(f.roots.clone());
    b.rename(RenameArgs {
        provider_id: Provider::Codex,
        source_path: rollout_path,
        session_id: new_id.into(),
        new_title: "新双列标题".into(),
    })
    .unwrap();
    let (t_col, n_col): (String, String) = db
        .query_row(
            "SELECT title, name FROM threads WHERE id=?1",
            [new_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(t_col, "新双列标题");
    assert_eq!(n_col, "新双列标题");
}

#[test]
fn codex_parallel_tools_builtin_searches_and_id_sanitization_to_claude() {
    let f = Fixture::new();
    let p = f.codex(&[
        codex_meta(),
        item(json!({"type":"message","role":"developer","content":[{"type":"input_text","text":"system rules"}]})),
        item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"查一下资料"}]})),
        item(json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"并行执行两个调用"}]})),
        item(json!({"type":"function_call","call_id":"call:mcp.1","name":"read","arguments":"{}"})),
        item(json!({"type":"tool_search_call","call_id":"ts_1","arguments":"{\"q\":\"git\"}"})),
        item(json!({"type":"function_call_output","call_id":"call:mcp.1","output":"ok1"})),
        item(json!({"type":"tool_search_output","call_id":"ts_1","tools":["git_status"]})),
        item(json!({"type":"web_search_call","status":"completed","action":{"type":"search","query":"rust"}})),
    ]);

    let res = convert::convert(&f.roots, &args(Provider::Codex, &p)).unwrap();
    assert_eq!(res["ok"], true);
    assert!(res["warnings"].as_array().unwrap().is_empty());

    let out_path = PathBuf::from(res["newSourcePath"].as_str().unwrap());
    let records = storage::history(&out_path).unwrap();
    let first_assistant = records
        .iter()
        .find(|r| r["type"] == "assistant")
        .expect("assistant message exists");
    let blocks = first_assistant["message"]["content"].as_array().unwrap();
    // Text + 2 parallel calls (`call_mcp_1` and `ts_1`) merged into one assistant message!
    let tool_ids: Vec<&str> = blocks
        .iter()
        .filter(|b| b["type"] == "tool_use")
        .filter_map(|b| b["id"].as_str())
        .collect();
    assert_eq!(tool_ids, vec!["call_mcp_1", "ts_1"]);
}

#[test]
fn preview_filters_claude_api_request_blobs_sidechains_dead_branches_and_codex_internal_context() {
    let f = Fixture::new();
    let claude_path = f.claude(
        ID,
        &[
            json!({"type":"user","uuid":"u1","parentUuid":null,"sessionId":ID,"cwd":"D:\\project","message":{"role":"user","content":"真实用户提问"}}),
            json!({"type":"api-request-blob","sessionId":ID,"message":{"role":"user","content":[{"type":"text","text":"打包请求重复文本，不应出现在预览"}]}}),
            json!({"type":"api-request-blob","sessionId":ID,"message":{"role":"assistant","content":[{"type":"text","text":"打包助手副本，不应出现在预览"}]}}),
            json!({"type":"assistant","uuid":"u_side","parentUuid":"u1","isSidechain":true,"sessionId":ID,"message":{"role":"assistant","content":"子代理旁路输出，不应出现在主预览"}}),
            json!({"type":"assistant","uuid":"u_dead","parentUuid":"u1","sessionId":ID,"message":{"role":"assistant","content":"废弃重试分支"}}),
            json!({"type":"assistant","uuid":"u2a","parentUuid":"u1","sessionId":ID,"message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"最终有效"}]}}),
            json!({"type":"assistant","uuid":"u2b","parentUuid":"u2a","sessionId":ID,"message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"最终有效回答"}]}}),
            json!({"type":"user","uuid":"u3","parentUuid":"u2b","sessionId":ID,"message":{"role":"user","content":[{"type":"image","source":{"type":"base64","data":"AAAA"}}]}}),
        ],
    );
    let claude_preview = sessions::preview(&claude_path, Provider::Claude).unwrap();
    let claude_texts: Vec<&str> = claude_preview
        .messages
        .iter()
        .map(|m| m.text.as_str())
        .collect();
    assert_eq!(
        claude_texts,
        vec!["真实用户提问", "最终有效回答", "[图片附件]"]
    );

    let codex_path = f.codex(&[
        codex_meta(),
        item(json!({"type":"message","role":"developer","content":[{"type":"input_text","text":"<permissions instructions> sandbox"}]})),
        item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"<codex_internal_context source=\"goal\"> Continue working"}]})),
        item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"真正的 Codex 提问"}]})),
        item(json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"真正的 Codex 回答"}]})),
        item(json!({"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,AAAA"},{"type":"input_text","text":"帮看报错图"}]})),
    ]);
    let codex_preview = sessions::preview(&codex_path, Provider::Codex).unwrap();
    let codex_texts: Vec<&str> = codex_preview
        .messages
        .iter()
        .map(|m| m.text.as_str())
        .collect();
    assert_eq!(
        codex_texts,
        vec![
            "真正的 Codex 提问",
            "真正的 Codex 回答",
            "[图片附件]\n帮看报错图"
        ]
    );

    let hits = sessions::search_contents(&f.roots, "真正的 Codex 回答");
    assert_eq!(hits.len(), 1);
    assert!(hits.get(ID).unwrap().contains("真正的 Codex 回答"));

    // Internal / blob strings must never surface in full-text search results
    assert!(sessions::search_contents(&f.roots, "打包请求重复文本").is_empty());
    assert!(sessions::search_contents(&f.roots, "codex_internal_context").is_empty());
}

#[test]
fn gemini_jsonl_deltas_rewind_patch_subagent_filter_and_native_rename() {
    let f = Fixture::new();
    let bucket_dir = f.roots.gemini.join("tmp").join("my-app");
    let chats_dir = bucket_dir.join("chats");
    fs::create_dir_all(&chats_dir).unwrap();
    fs::write(bucket_dir.join(".project_root"), "D:\\project").unwrap();

    // 1. Subagent session must be filtered out
    let sub_id = "99999999-1111-4111-8111-999999999999";
    let sub_path = chats_dir.join("session-2026-12-20T10-00-99999999.jsonl");
    storage::write_new(
        &sub_path,
        &[
            json!({"sessionId":sub_id,"projectHash":"abc","startTime":"2026-12-20T10:00:00Z","kind":"subagent"}),
            json!({"id":"m1","timestamp":"2026-12-20T10:00:01Z","type":"user","content":[{"text":"subagent task"}]}),
        ],
    )
    .unwrap();

    // 2. Main JSONL session with `<session_context>`, same-id overwrite, `$patch`, `$rewindTo`, and legacy `.json` sibling dedup
    let short = &ID[..8];
    let legacy_json = chats_dir.join(format!("session-2026-12-20T10-05-{short}.json"));
    fs::write(
        &legacy_json,
        serde_json::to_vec(&json!({
            "sessionId": ID,
            "projectHash": "abc",
            "startTime": "2026-12-20T10:05:00Z",
            "lastUpdated": "2026-12-20T10:05:02Z",
            "messages": [
                {"id":"u0","timestamp":"2026-12-20T10:05:01Z","type":"user","content":"旧版单文件提问"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let jsonl_path = chats_dir.join(format!("session-2026-12-20T10-05-{short}.jsonl"));
    storage::write_new(
        &jsonl_path,
        &[
            json!({"sessionId":ID,"projectHash":"abc","startTime":"2026-12-20T10:05:00Z","kind":"main"}),
            json!({"id":"ctx","timestamp":"2026-12-20T10:05:00Z","type":"user","content":[{"text":"<session_context>\n- **Workspace Directories:**\n  - D:\\project\n</session_context>"}]}),
            json!({"id":"u1","timestamp":"2026-12-20T10:05:01Z","type":"user","content":[{"text":"帮我优化 Gemini 扫描器"}]}),
            json!({"id":"g1","timestamp":"2026-12-20T10:05:02Z","type":"gemini","content":"正在分析...","toolCalls":[{"id":"tc1","name":"read_file","args":{"path":"a.rs"},"status":"executing","timestamp":"2026-12-20T10:05:02Z"}]}),
            json!({"id":"g1","timestamp":"2026-12-20T10:05:03Z","type":"gemini","content":"初步方案","toolCalls":[{"id":"tc1","name":"read_file","args":{"path":"a.rs"},"status":"executing","timestamp":"2026-12-20T10:05:02Z"}]}),
            json!({"$patch":{"id":"g1","content":"补丁更新后的正式方案","toolCalls":[{"id":"tc1","result":"fn main() {}"}]}}),
            json!({"id":"u_rewound","timestamp":"2026-12-20T10:05:04Z","type":"user","content":[{"text":"这条提问随后被 rewind 撤销了"}]}),
            json!({"$rewindTo":"u_rewound"}),
            json!({"id":"u2","timestamp":"2026-12-20T10:05:05Z","type":"user","content":[{"text":"请加上落盘缓存测试"}]}),
            json!({"id":"g2","timestamp":"2026-12-20T10:05:06Z","type":"gemini","content":"落盘缓存测试已补充完毕"}),
        ],
    )
    .unwrap();

    let cache_dir = f._temp.path().join("scan-cache");
    let b = Backend::with_cache_dir(f.roots.clone(), &cache_dir);
    let list = b.list(Provider::Gemini);
    // Subagent skipped & legacy `.json` deduplicated in favor of `.jsonl`
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].session_id, ID);
    assert_eq!(list[0].project_dir.as_deref(), Some("D:\\project"));
    assert_eq!(list[0].title.as_deref(), Some("帮我优化 Gemini 扫描器"));
    assert_eq!(list[0].title_source, "firstMessage");
    assert_eq!(list[0].resume_command, format!("gemini --resume {ID}"));
    assert!(cache_dir.join("gemini-scan-cache-v1.json").is_file());

    let prev = sessions::preview(&jsonl_path, Provider::Gemini).unwrap();
    let texts: Vec<&str> = prev.messages.iter().map(|m| m.text.as_str()).collect();
    assert_eq!(
        texts,
        vec![
            "帮我优化 Gemini 扫描器",
            "补丁更新后的正式方案",
            "请加上落盘缓存测试",
            "落盘缓存测试已补充完毕"
        ]
    );

    // Rewound & `<session_context>` content must not leak into full-text search
    assert!(sessions::search_contents(&f.roots, "Workspace Directories").is_empty());
    assert!(sessions::search_contents(&f.roots, "rewind 撤销").is_empty());
    let hits = sessions::search_contents(&f.roots, "落盘缓存测试已补充完毕");
    assert!(hits.contains_key(&ID.to_lowercase()));

    // Native F2 rename appends `$set.summary` without rewriting existing JSONL prefix
    let original_bytes = fs::read(&jsonl_path).unwrap();
    b.rename(RenameArgs {
        provider_id: Provider::Gemini,
        source_path: jsonl_path.to_string_lossy().into(),
        session_id: ID.into(),
        new_title: "Gemini 自定义任务名".into(),
    })
    .unwrap();
    assert!(fs::read(&jsonl_path).unwrap().starts_with(&original_bytes));
    let updated = b.list(Provider::Gemini);
    assert_eq!(updated[0].title.as_deref(), Some("Gemini 自定义任务名"));
    assert_eq!(updated[0].title_source, "custom");
}

#[test]
fn three_way_claude_gemini_codex_roundtrip_conversion() {
    let f = Fixture::new();
    let db = f.db();
    let _ = db;

    let claude_src = f.claude(
        ID,
        &[
            json!({"type":"user","uuid":"u1","parentUuid":null,"sessionId":ID,"cwd":"D:\\project","timestamp":"2026-12-20T01:00:00Z","message":{"role":"user","content":"重构存储层支持三引擎"}}),
            json!({"type":"assistant","uuid":"a1","parentUuid":"u1","sessionId":ID,"cwd":"D:\\project","timestamp":"2026-12-20T01:00:02Z","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"我先读取配置"},{"type":"tool_use","id":"toolu_1","name":"Read","input":{"file_path":"storage.rs"}}]}}),
            json!({"type":"user","uuid":"u2","parentUuid":"a1","sessionId":ID,"cwd":"D:\\project","timestamp":"2026-12-20T01:00:03Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"pub struct Roots","is_error":false}]}}),
            json!({"type":"assistant","uuid":"a2","parentUuid":"u2","sessionId":ID,"cwd":"D:\\project","timestamp":"2026-12-20T01:00:05Z","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"已定位 Roots 结构体"}]}}),
        ],
    );

    // Hop 1: Claude -> Gemini
    let to_gemini = convert::convert(
        &f.roots,
        &ConvertArgs {
            provider_id: Provider::Claude,
            content_revision: None,
            target_provider: Some(Provider::Gemini),
            source_path: claude_src.to_string_lossy().into(),
            session_id: ID.into(),
            title: Some("三引擎改造".into()),
        },
    )
    .unwrap();
    assert_eq!(to_gemini["ok"], true);
    assert_eq!(to_gemini["targetProvider"], "gemini");
    assert_eq!(to_gemini["newTitle"], "三引擎改造 ⟲自Claude");
    let gemini_id = to_gemini["newSessionId"].as_str().unwrap().to_owned();
    let gemini_path = PathBuf::from(to_gemini["newSourcePath"].as_str().unwrap());
    assert!(gemini_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .ends_with(&format!("-{}.jsonl", &gemini_id[..8])));
    assert!(f.roots.gemini.join("projects.json").is_file());
    f.roots
        .verify(
            Provider::Gemini,
            &gemini_path.to_string_lossy(),
            Some(&gemini_id),
        )
        .unwrap();

    // Hop 2: Gemini -> Codex (verifying stacked suffix cleanup -> `⟲自Gemini` and tool preservation)
    let to_codex = convert::convert(
        &f.roots,
        &ConvertArgs {
            provider_id: Provider::Gemini,
            content_revision: None,
            target_provider: Some(Provider::Codex),
            source_path: gemini_path.to_string_lossy().into(),
            session_id: gemini_id,
            title: Some(to_gemini["newTitle"].as_str().unwrap().into()),
        },
    )
    .unwrap();
    assert_eq!(to_codex["ok"], true);
    assert_eq!(to_codex["targetProvider"], "codex");
    assert_eq!(to_codex["newTitle"], "三引擎改造 ⟲自Gemini");
    let codex_id = to_codex["newSessionId"].as_str().unwrap().to_owned();
    let codex_path = PathBuf::from(to_codex["newSourcePath"].as_str().unwrap());

    // Hop 3: Codex -> Gemini
    let back_to_gemini = convert::convert(
        &f.roots,
        &ConvertArgs {
            provider_id: Provider::Codex,
            content_revision: None,
            target_provider: Some(Provider::Gemini),
            source_path: codex_path.to_string_lossy().into(),
            session_id: codex_id,
            title: Some(to_codex["newTitle"].as_str().unwrap().into()),
        },
    )
    .unwrap();
    assert_eq!(back_to_gemini["ok"], true);
    assert_eq!(back_to_gemini["newTitle"], "三引擎改造 ⟲自Codex");
    let final_gemini_path = PathBuf::from(back_to_gemini["newSourcePath"].as_str().unwrap());
    let final_preview = sessions::preview(&final_gemini_path, Provider::Gemini).unwrap();
    let final_texts: Vec<&str> = final_preview
        .messages
        .iter()
        .map(|m| m.text.as_str())
        .collect();
    assert_eq!(
        final_texts,
        vec![
            "重构存储层支持三引擎",
            "我先读取配置",
            "已定位 Roots 结构体"
        ]
    );
}

#[test]
fn gemini_legacy_sha256_self_heal_media_preview_and_part_tool_conversion() {
    let f = Fixture::new();
    let project_dir_backslash = r"D:\my_workspace";
    let project_dir_slash = "D:/my_workspace";
    // Upstream `gemini-cli` `toAbsolutePath` on Windows may hash forward-slash form
    let legacy_bucket = session_manager::gemini::sha256_hex(project_dir_slash);
    let chats_dir = f
        .roots
        .gemini
        .join("tmp")
        .join(&legacy_bucket)
        .join("chats");
    fs::create_dir_all(&chats_dir).unwrap();

    // Also create non-chat sibling & nested subagent files to assert `Roots::verify` rejects them
    let logs_file = f
        .roots
        .gemini
        .join("tmp")
        .join(&legacy_bucket)
        .join("logs.json");
    fs::write(&logs_file, "{}").unwrap();
    let nested_sub = chats_dir.join("subagent");
    fs::create_dir_all(&nested_sub).unwrap();
    let nested_file = nested_sub.join("session-2026-12-20T01-00-11111111.jsonl");
    fs::write(&nested_file, "{}").unwrap();
    assert!(f
        .roots
        .verify(Provider::Gemini, &logs_file.to_string_lossy(), None)
        .is_err());
    assert!(f
        .roots
        .verify(Provider::Gemini, &nested_file.to_string_lossy(), None)
        .is_err());

    let short = &ID[..8];
    // Differently-timestamped legacy `.json` + newer `.jsonl` for the same sessionId
    let older_json = chats_dir.join(format!("session-2026-12-19T08-00-{short}.json"));
    fs::write(
        &older_json,
        serde_json::to_vec(&json!({
            "sessionId": ID,
            "projectHash": legacy_bucket,
            "startTime": "2026-12-19T08:00:00Z",
            "lastUpdated": "2026-12-19T08:01:00Z",
            "messages": [
                {"id":"old_u","timestamp":"2026-12-19T08:00:05Z","type":"user","content":"旧时间前缀消息"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let migrated_jsonl = chats_dir.join(format!("session-2026-12-20T09-30-{short}.jsonl"));
    storage::write_new(
        &migrated_jsonl,
        &[
            json!({"sessionId":ID,"projectHash":legacy_bucket,"startTime":"2026-12-20T09:30:00Z"}),
            // Arbitrary non-message object carrying `"id"` without valid message `"type"` must be ignored
            json!({"id":" spurious_meta ","type":"telemetry","content":"不应出现在对话预览"}),
            // User message with inline image + text
            json!({
                "id":"u_img",
                "timestamp":"2026-12-20T09:30:01Z",
                "type":"user",
                "content":[
                    {"inlineData":{"mimeType":"image/png","data":"iVBORw0KGgo="}},
                    {"text":"帮我看下这张报错截图"}
                ]
            }),
            // Assistant message using GenAI SDK `Part.functionCall` + `thought: true`
            json!({
                "id":"g_fc",
                "timestamp":"2026-12-20T09:30:02Z",
                "type":"gemini",
                "content":[
                    {"thought":true,"text":"先查看日志"},
                    {"text":"我来检查报错位置"},
                    {"functionCall":{"id":"fc_1","name":"read_file","args":{"path":"main.rs"}}}
                ]
            }),
            // Standalone `Part.functionResponse` on user role + final reply + trailing `/quit`
            json!({
                "id":"u_fr",
                "timestamp":"2026-12-20T09:30:03Z",
                "type":"user",
                "content":[
                    {"functionResponse":{"id":"fc_1","name":"read_file","response":{"error":"ENOENT"}}}
                ]
            }),
            json!({
                "id":"g_done",
                "timestamp":"2026-12-20T09:30:04Z",
                "type":"gemini",
                "content":"发现 main.rs 不存在"
            }),
            json!({
                "id":"u_quit",
                "timestamp":"2026-12-20T09:30:05Z",
                "type":"user",
                "content":"/quit"
            }),
        ],
    )
    .unwrap();

    let b = Backend::new(f.roots.clone());
    // 1. Cold scan before Claude/Codex caches know about `D:\my_workspace`
    let initial = b.list(Provider::Gemini);
    assert_eq!(
        initial.len(),
        1,
        "differently-timestamped .json and .jsonl must dedup"
    );
    assert_eq!(initial[0].source_path, migrated_jsonl.to_string_lossy());
    assert!(initial[0].project_dir.is_none());

    // 2. Populate Claude cache with `D:\my_workspace`, then re-list Gemini -> cached `None` self-heals!
    f.claude(
        OTHER,
        &[json!({"type":"user","uuid":"cu1","parentUuid":null,"sessionId":OTHER,"cwd":project_dir_backslash,"timestamp":"2026-12-20T09:00:00Z","message":{"role":"user","content":"seed dir"}})],
    );
    let _ = b.list(Provider::Claude);
    let healed = b.list(Provider::Gemini);
    assert_eq!(healed.len(), 1);
    assert_eq!(
        healed[0].project_dir.as_deref(),
        Some(project_dir_backslash)
    );

    // 3. Preview renders `[图片附件]`, ignores telemetry record & `/quit`
    let prev = sessions::preview(&migrated_jsonl, Provider::Gemini).unwrap();
    let prev_texts: Vec<&str> = prev.messages.iter().map(|m| m.text.as_str()).collect();
    assert_eq!(
        prev_texts,
        vec![
            "[图片附件]\n帮我看下这张报错截图",
            "我来检查报错位置",
            "发现 main.rs 不存在"
        ]
    );

    // 4. `convert_with_known_dirs` resolves legacy SHA-256 cwd and preserves `Part.functionCall` + error `functionResponse`
    let converted = convert::convert_with_known_dirs(
        &f.roots,
        &ConvertArgs {
            provider_id: Provider::Gemini,
            content_revision: None,
            target_provider: Some(Provider::Claude),
            source_path: migrated_jsonl.to_string_lossy().into(),
            session_id: ID.into(),
            title: Some("截图排障".into()),
        },
        &[project_dir_backslash.to_owned()],
    )
    .unwrap();
    assert_eq!(converted["ok"], true);
    assert_eq!(converted["projectDir"], project_dir_backslash);
    let warnings = converted["warnings"].as_array().unwrap();
    assert!(warnings
        .iter()
        .any(|w| w.as_str().unwrap().contains("思考记录")));
    assert!(warnings
        .iter()
        .any(|w| w.as_str().unwrap().contains("图片")));

    let claude_out = PathBuf::from(converted["newSourcePath"].as_str().unwrap());
    let records = storage::history(&claude_out).unwrap();
    let has_error_tool_result = records.iter().any(|r| {
        r["message"]["content"].as_array().is_some_and(|arr| {
            arr.iter()
                .any(|b| b["type"] == "tool_result" && b["is_error"] == true)
        })
    });
    assert!(
        has_error_tool_result,
        "standalone functionResponse error must be preserved"
    );
}

#[test]
fn claude_fork_with_long_file_history_snapshot_prefix_keeps_cwd_and_title() {
    let f = Fixture::new();
    let dir = f.roots.claude.join("projects").join("D--forked");
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{ID}.jsonl"));
    // Claude writes `type` first; serde_json would sort keys, so build these lines by hand.
    let mut text = String::new();
    for i in 0..60 {
        text.push_str(&format!(
            "{{\"type\":\"file-history-snapshot\",\"messageId\":\"m{i}\",\"snapshot\":{{\"trackedFileBackups\":{{}}}}}}\n"
        ));
    }
    let user = json!({"type":"user","uuid":"u1","parentUuid":null,"sessionId":ID,"cwd":"D:\\forked","timestamp":"2026-12-20T01:00:00Z","message":{"role":"user","content":"分叉后继续重构存储层"}});
    text.push_str(&format!("{user}\n"));
    fs::write(&path, text).unwrap();

    let list = Backend::new(f.roots.clone()).list(Provider::Claude);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].project_dir.as_deref(), Some("D:\\forked"));
    assert_eq!(list[0].title.as_deref(), Some("分叉后继续重构存储层"));
}

#[test]
fn gemini_header_meta_reads_identity_from_first_records_and_skips_help_titles() {
    let f = Fixture::new();
    let chats = f.roots.gemini.join("tmp").join("proj").join("chats");
    fs::create_dir_all(&chats).unwrap();
    let path = chats.join(format!("session-2026-12-20T10-00-{}.jsonl", &ID[..8]));
    let mut records = vec![
        json!({"sessionId":ID,"projectHash":"abc","startTime":"2026-12-20T10:00:00Z","kind":"main"}),
        json!({"id":"ctx","timestamp":"2026-12-20T10:00:00Z","type":"user","content":[{"text":"<session_context>\n- **Workspace Directories:**\n  - D:\\gem\n</session_context>"}]}),
        json!({"id":"help","timestamp":"2026-12-20T10:00:01Z","type":"user","content":[{"text":"?"}]}),
        json!({"id":"u1","timestamp":"2026-12-20T10:00:02Z","type":"user","content":[{"text":"真正的问题"}]}),
    ];
    for i in 0..200 {
        records.push(json!({"id":format!("g{i}"),"timestamp":"2026-12-20T10:01:00Z","type":"gemini","content":format!("回复 {i}")}));
    }
    storage::write_new(&path, &records).unwrap();

    let meta = session_manager::gemini::read_header_meta(&path)
        .unwrap()
        .unwrap();
    assert_eq!(meta.session_id, ID);
    assert_eq!(meta.cwd.as_deref(), Some("D:\\gem"));
    assert_eq!(meta.project_hash.as_deref(), Some("abc"));
    assert!(meta.start_time.is_some());

    let list = Backend::new(f.roots.clone()).list(Provider::Gemini);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].title.as_deref(), Some("真正的问题"));
}

#[test]
fn git_branch_is_read_from_head_files_without_git_binary() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let nested = repo.join("src").join("deep");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::write(
        repo.join(".git").join("HEAD"),
        "ref: refs/heads/feat/login\n",
    )
    .unwrap();
    assert_eq!(
        storage::resolve_git_branch(&nested).as_deref(),
        Some("feat/login")
    );

    // Detached HEAD
    fs::write(
        repo.join(".git").join("HEAD"),
        "0123456789abcdef0123456789abcdef01234567\n",
    )
    .unwrap();
    assert_eq!(
        storage::resolve_git_branch(&repo).as_deref(),
        Some("@0123456")
    );

    // Worktree: `.git` is a file pointing at a relative gitdir
    let wt = temp.path().join("wt");
    let wt_git = repo.join(".git").join("worktrees").join("wt");
    fs::create_dir_all(&wt).unwrap();
    fs::create_dir_all(&wt_git).unwrap();
    fs::write(wt_git.join("HEAD"), "ref: refs/heads/claude-wt\n").unwrap();
    fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    assert_eq!(
        storage::resolve_git_branch(&wt).as_deref(),
        Some("claude-wt")
    );

    // Outside any repository
    let plain = temp.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    assert!(
        storage::resolve_git_branch(&plain).is_none()
            || temp.path().ancestors().any(|a| a.join(".git").exists())
    );
}

#[test]
fn all_six_handoffs_preserve_source_and_readable_context() {
    use Provider::{Claude, Codex, Gemini};
    let f = Fixture::new();
    let _db = f.db();
    let project = f._temp.path().join("项目 1");
    fs::create_dir(&project).unwrap();
    let path = f.claude(ID, &[
        json!({"type":"user","uuid":"q","sessionId":ID,"cwd":project,"timestamp":"2026-12-20T01:00:00Z","message":{"role":"user","content":"交接样本 42"}}),
        json!({"type":"assistant","uuid":"a","parentUuid":"q","sessionId":ID,"cwd":project,"timestamp":"2026-12-20T01:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"确认保留中文与数字"}]}})
    ]);
    let handoff = |from, path: &Path, id: &str, to| {
        let original = fs::read(path).unwrap();
        let converted = convert::convert(
            &f.roots,
            &ConvertArgs {
                provider_id: from,
                content_revision: None,
                target_provider: Some(to),
                source_path: path.to_string_lossy().into(),
                session_id: id.into(),
                title: Some("交接验证".into()),
            },
        )
        .unwrap();
        assert_eq!(converted["ok"], true, "{from:?} → {to:?}");
        assert_eq!(fs::read(path).unwrap(), original);
        let copy = PathBuf::from(converted["newSourcePath"].as_str().unwrap());
        let new_id = converted["newSessionId"].as_str().unwrap().to_string();
        assert_ne!(new_id, id);
        if to == Codex {
            let rows = storage::history(&copy).unwrap();
            let events: Vec<_> = rows
                .iter()
                .filter(|v| v["type"] == "event_msg")
                .map(|v| (&v["payload"]["type"], &v["payload"]["message"]))
                .collect();
            assert_eq!(
                events,
                [
                    (&json!("user_message"), &json!("交接样本 42")),
                    (&json!("agent_message"), &json!("确认保留中文与数字")),
                ]
            );
        }
        f.roots
            .verify(to, &copy.to_string_lossy(), Some(&new_id))
            .unwrap();
        let preview = sessions::preview(&copy, to).unwrap();
        let texts: Vec<_> = preview.messages.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(
            texts,
            ["交接样本 42", "确认保留中文与数字"],
            "{from:?} → {to:?}"
        );
        (copy, new_id)
    };
    for source in [Codex, Gemini] {
        let (path, id) = handoff(Claude, &path, ID, source);
        for target in [Claude, Codex, Gemini] {
            if target != source {
                handoff(source, &path, &id, target);
            }
        }
    }
}

fn duplicate(f: &Fixture, provider: Provider, path: &Path) -> (PathBuf, String, Vec<Value>) {
    let original = fs::read(path).unwrap();
    let mut request = args(provider, path);
    request.target_provider = Some(provider);
    let result = convert::convert(&f.roots, &request).unwrap();
    let copy = PathBuf::from(result["newSourcePath"].as_str().unwrap());
    let id = result["newSessionId"].as_str().unwrap().to_string();
    assert_ne!(id, ID);
    assert_ne!(copy, path);
    assert_eq!(result["targetProvider"], json!(provider));
    assert_eq!(result["resumeCommand"], provider.command(&id));
    assert_eq!(result["newTitle"], "测试标题 · 副本");
    f.roots
        .verify(provider, &copy.to_string_lossy(), Some(&id))
        .unwrap();
    assert_eq!(fs::read(path).unwrap(), original);
    let lines = storage::history(&copy).unwrap();
    (copy, id, lines)
}

#[test]
fn duplicate_claude_rebuilds_active_chain_without_copying_side_effects() {
    let f = Fixture::new();
    let image =
        json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"AA=="}});
    let p = f.claude(ID, &[
        json!({"type":"user","sessionId":ID,"cwd":"D:\\project","uuid":"q","message":{"role":"user","content":[image,{"type":"text","text":"描述图片"}]}}),
        json!({"type":"assistant","uuid":"discard","parentUuid":"q","message":{"role":"assistant","content":"旧回复"}}),
        json!({"type":"assistant","uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"Read","input":{"file_path":"example"}}]}}),
        json!({"type":"user","uuid":"o","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":[image]}]}}),
        json!({"type":"assistant","uuid":"b","parentUuid":"o","message":{"role":"assistant","content":[{"type":"text","text":"蓝色"}]}}),
        json!({"type":"assistant","isSidechain":true,"message":{"content":"旁路"}}),
        json!({"type":"file-history-snapshot","snapshot":{"messageId":"b"}}),
        json!({"type":"custom-title","customTitle":"原始标题","sessionId":ID}),
    ]);
    let (copy, id, lines) = duplicate(&f, Provider::Claude, &p);
    assert_eq!(lines.len(), 5);
    assert_eq!(lines[0]["message"]["content"][0], image);
    assert!(lines[0]["parentUuid"].is_null());
    assert_ne!(lines[0]["uuid"], "q");
    for i in 1..4 {
        assert_eq!(lines[i]["parentUuid"], lines[i - 1]["uuid"]);
    }
    assert_eq!(lines[2]["message"]["content"][0]["content"][0], image);
    assert_eq!(lines[3]["message"]["content"][0]["text"], "蓝色");
    assert_eq!(lines[4]["customTitle"], "测试标题 · 副本");
    assert!(lines.iter().all(|v| v["sessionId"] == id));
    let before = hash(&p);
    storage::append(&copy, &user(&id, "仅在副本", "2026-11-09T01:00:00Z")).unwrap();
    assert_eq!(hash(&p), before);
    let (_, next, _) = duplicate(&f, Provider::Claude, &p);
    assert_ne!(id, next);
}

#[test]
fn duplicate_codex_preserves_native_context_and_rebuilds_only_active_events() {
    let f = Fixture::new();
    let db = f.db();
    let prompt = json!({"type":"message","role":"user","content":[
        {"type":"input_text","text":"检查图片"},{"type":"input_image","image_url":"data:image/png;base64,AA=="}
    ]});
    let tool = json!({"type":"custom_tool_call","call_id":"call-1","name":"tool","input":"item"});
    let output = json!({"type":"custom_tool_call_output","call_id":"call-1","output":"ok"});
    let p = f.codex(&[
        codex_meta(),
        json!({"type":"turn_context","payload":{"turn_id":"old","approval_policy":"never","sandbox_policy":{"type":"danger-full-access"}}}),
        item(prompt.clone()),
        item(tool.clone()),
        item(output.clone()),
        item(json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"已检查"}]})),
        json!({"type":"event_msg","payload":{"type":"user_message","message":"撤回的内容"}}),
        item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"撤回的内容"}]})),
        json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
    ]);
    let (copy, id, lines) = duplicate(&f, Provider::Codex, &p);
    assert_eq!(lines[0]["payload"]["id"], id);
    assert_ne!(lines[1]["payload"]["turn_id"], "old");
    assert_ne!(lines[1]["payload"]["approval_policy"], "never");
    assert_eq!(
        lines[2]["payload"]["images"][0],
        "data:image/png;base64,AA=="
    );
    assert_eq!(lines[3]["payload"], prompt);
    assert_eq!(lines[4]["payload"], tool);
    assert_eq!(lines[5]["payload"], output);
    assert_eq!(lines[6]["payload"]["message"], "已检查");
    assert_eq!(lines.len(), 8);
    assert!(!fs::read_to_string(&copy).unwrap().contains("撤回的内容"));
    let registered: String = db
        .query_row(
            "SELECT rollout_path FROM threads WHERE id = ?1",
            [&id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(PathBuf::from(registered), copy);
}

#[test]
fn duplicate_gemini_materializes_patches_rewinds_and_media_before_changing_ids() {
    let f = Fixture::new();
    let project = f._temp.path().join("example");
    fs::create_dir(&project).unwrap();
    let p = f
        .roots
        .gemini
        .join("tmp/example/chats/session-2026-12-20T10-00-12345678.jsonl");
    let image = json!({"inlineData":{"mimeType":"image/png","data":"AA=="}});
    storage::write_new(&p, &[
        json!({"sessionId":ID,"kind":"main","directories":[project]}),
        json!({"id":"q","type":"user","content":[{"text":"看看图片"},image]}),
        json!({"id":"a","type":"gemini","content":"草稿","displayContent":"过期内容",
            "toolCalls":[{"id":"t","name":"example","status":"pending"}]}),
        json!({"$patch":{"id":"a","content":"已完成","toolCalls":[{"id":"t","result":"42","status":"success"}]}}),
        json!({"id":"old","type":"user","content":"已撤回"}),
        json!({"$rewindTo":"old"}),
    ]).unwrap();
    let (_, id, lines) = duplicate(&f, Provider::Gemini, &p);
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0]["sessionId"], id);
    assert_ne!(lines[1]["id"], "q");
    assert_eq!(lines[1]["content"][1], image);
    assert_eq!(lines[2]["content"], "已完成");
    assert!(lines[2].get("displayContent").is_none());
    assert_eq!(lines[2]["toolCalls"][0]["result"], "42");
    assert_eq!(lines[2]["toolCalls"][0]["name"], "example");
}

#[test]
fn duplicate_rejects_empty_stale_and_mismatched_sources_without_creating_files() {
    let f = Fixture::new();
    let p = f.codex(&[codex_meta()]);
    let mut request = args(Provider::Codex, &p);
    request.target_provider = Some(Provider::Codex);
    let before = hash(&p);
    assert!(convert::convert(&f.roots, &request)
        .unwrap_err()
        .contains("没有可复制"));
    request.content_revision = Some("old".into());
    assert!(convert::convert(&f.roots, &request)
        .unwrap_err()
        .contains("已变化"));
    request.content_revision = None;
    request.session_id = OTHER.into();
    assert!(convert::convert(&f.roots, &request)
        .unwrap_err()
        .contains("不匹配"));
    assert_eq!(hash(&p), before);
    assert_eq!(storage::files(&f.roots.codex).len(), 1);
}

#[test]
fn duplicate_codex_can_resume_a_rollout_starting_with_compacted_context() {
    let f = Fixture::new();
    let p = f.codex(&[
        codex_meta(),
        json!({"type":"compacted","payload":{"replacement_history":[
            {"type":"message","role":"user","content":[{"type":"input_text","text":"之前的问题"}]},
            {"type":"message","role":"assistant","content":[{"type":"output_text","text":"已有回答"}]}
        ]}}),
    ]);
    let (copy, _, _) = duplicate(&f, Provider::Codex, &p);
    let preview = sessions::preview(&copy, Provider::Codex).unwrap();
    assert_eq!(preview.messages[0].text, "之前的问题");
    assert_eq!(preview.messages[1].text, "已有回答");
}
