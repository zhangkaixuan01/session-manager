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
            sqlite_home: None,
        };
        fs::create_dir_all(&roots.codex).unwrap();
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
