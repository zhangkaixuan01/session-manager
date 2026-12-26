use serde_json::{json, Value};
use session_manager::{docs, gemini::ensure_project_chats_dir};
use std::fs;

#[test]
fn damaged_or_unreadable_registry_must_not_be_reinitialized() {
    let dir = tempfile::tempdir().unwrap();
    let registry = dir.path().join("projects.json");
    for raw in [
        "",
        r#"{"projects":{"/old":"old"}"#,
        "null",
        r#"{"projects":[]}"#,
    ] {
        fs::write(&registry, raw).unwrap();
        assert!(ensure_project_chats_dir(dir.path(), "/next").is_err());
        assert_eq!(fs::read_to_string(&registry).unwrap(), raw);
    }
    fs::remove_file(&registry).unwrap();
    fs::create_dir(&registry).unwrap();
    assert!(ensure_project_chats_dir(dir.path(), "/next").is_err());
}

#[test]
fn concurrent_gemini_registrations_preserve_fields_and_project_mappings() {
    let dir = tempfile::tempdir().unwrap();
    let registry = dir.path().join("projects.json");
    let initial = json!({"projects":{"/previous":"previous"},"revision":3});
    fs::write(&registry, initial.to_string()).unwrap();
    std::thread::scope(|scope| {
        for i in 0..6 {
            let root = dir.path();
            scope.spawn(move || {
                let (chats, _) = ensure_project_chats_dir(root, &format!("/project-{i}")).unwrap();
                assert!(chats.is_dir());
                assert!(chats.parent().unwrap().join(".project_root").is_file());
            });
        }
    });
    let value: Value = serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
    assert_eq!(value["revision"], 3);
    assert_eq!(value["projects"]["/previous"], "previous");
    assert_eq!(value["projects"].as_object().unwrap().len(), 7);
}

#[test]
fn invalid_todos_are_never_overwritten_even_if_a_save_arrives() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("todos.json");
    for raw in ["", "  ", r#"[{"text":"recover me""#] {
        fs::write(&path, raw).unwrap();
        assert!(docs::read_todos(dir.path()).is_err());
        assert!(docs::write_todos(dir.path(), &[]).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
    }
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(docs::read_todos(dir.path()).is_err());
}

#[test]
fn document_save_requires_the_exact_baseline_or_a_new_path() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("doc.md");
    let path = file.to_str().unwrap();
    let save = |content: &str, expected: Option<&str>| {
        docs::write_doc(path, content, Some("lf"), Some(false), expected, &[])
    };
    let first = save("original", None).unwrap();
    assert_eq!(
        first.version.as_ref().unwrap(),
        &docs::read_doc(path).unwrap().version
    );
    fs::write(&file, "external").unwrap(); // same byte length
    assert!(save("stale", first.version.as_deref()).is_err());
    assert!(save("", None).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "external");
    let current = docs::read_doc(path).unwrap();
    save("", Some(&current.version)).unwrap(); // explicit deletion of all text is valid
    assert!(fs::read(&file).unwrap().is_empty());
    fs::write(&file, b"important\x00data").unwrap();
    assert!(docs::read_doc(path).is_err());
    assert!(save("", None).is_err());
    assert_eq!(fs::read(&file).unwrap(), b"important\x00data");
    fs::remove_file(&file).unwrap();
    assert!(save("restore", Some(&current.version)).is_err());
    assert!(!file.exists());
    save("restore", None).unwrap();
}

#[test]
fn save_as_cannot_replace_an_open_document_under_an_alias() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("doc.txt");
    let alias = dir.path().join("alias.txt");
    fs::write(&target, "original").unwrap();
    fs::hard_link(&target, &alias).unwrap();
    let path = alias.to_str().unwrap();
    let file = docs::read_doc(path).unwrap();
    assert!(docs::write_doc(
        path,
        "replace",
        None,
        None,
        Some(&file.version),
        &[target.to_string_lossy().into_owned()]
    )
    .is_err());
    assert_eq!(fs::read_to_string(alias).unwrap(), "original");
}

#[cfg(unix)]
#[test]
fn document_save_follows_symlinks_and_preserves_permissions() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("script.sh");
    let link = dir.path().join("alias.sh");
    fs::write(&file, "original").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o750)).unwrap();
    symlink(&file, &link).unwrap();
    let path = link.to_str().unwrap();
    let current = docs::read_doc(path).unwrap();
    docs::write_doc(path, "new", None, None, Some(&current.version), &[]).unwrap();
    assert!(link.is_symlink());
    assert_eq!(fs::read_to_string(&file).unwrap(), "new");
    assert_eq!(
        fs::metadata(file).unwrap().permissions().mode() & 0o777,
        0o750
    );
}

#[test]
fn workspace_roundtrips_large_and_empty_drafts_and_rejects_corrupt_data() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = json!({"tabs":[
        {"id":"untitled-1","path":null,"unsavedDraft":"文".repeat(262145)},
        {"id":"/demo","path":"/demo","unsavedDraft":"","baseVersion":"v1"}
    ]});
    assert!(docs::read_workspace(dir.path()).unwrap().is_none());
    docs::write_workspace(dir.path(), workspace.clone()).unwrap();
    assert_eq!(
        docs::read_workspace(dir.path()).unwrap().unwrap(),
        workspace
    );
    let path = dir.path().join("doc-workspace-v2.json");
    fs::write(&path, b"{").unwrap();
    assert!(docs::read_workspace(dir.path()).is_err());
    assert!(docs::write_workspace(dir.path(), json!({"tabs":[]})).is_err());
    assert_eq!(fs::read(path).unwrap(), b"{");
}

#[test]
fn todos_retain_all_pending_items_and_back_up_the_previous_version() {
    let dir = tempfile::tempdir().unwrap();
    let items: Vec<_> = (0..5001)
        .map(|n| docs::TodoEntry {
            id: n.to_string(),
            text: "work".into(),
            completed: false,
            completed_at: None,
            created_at: n,
            active_date: "2026-12-24".into(),
            created_date: "2026-12-24".into(),
            sort_order: None,
        })
        .collect();
    docs::write_todos(dir.path(), &items).unwrap();
    assert_eq!(docs::read_todos(dir.path()).unwrap().unwrap(), items);
    docs::write_todos(dir.path(), &[]).unwrap();
    let backup = fs::read(dir.path().join("todos.json.bak")).unwrap();
    assert_eq!(
        serde_json::from_slice::<Vec<docs::TodoEntry>>(&backup).unwrap(),
        items
    );
    assert_eq!(docs::read_todos(dir.path()).unwrap(), Some(vec![]));
}

#[test]
fn document_limit_includes_bom_and_encoded_endings_and_export_never_clobbers() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("限额.md");
    let name = path.to_str().unwrap();
    let exact = format!("{}字\n", "a".repeat(2 * 1024 * 1024 - 8));
    let over = format!("{exact}a");
    let save = |s: &str, version: Option<&str>| {
        docs::write_doc(name, s, Some("crlf"), Some(true), version, &[])
    };
    assert!(save(&over, None).unwrap_err().contains("2 MiB"));
    assert!(!path.exists());
    let v = save(&exact, None).unwrap();
    assert_eq!(v.size_bytes, 2 * 1024 * 1024);
    assert!(!docs::read_doc(name).unwrap().read_only);
    assert!(save(&over, v.version.as_deref()).is_err());
    assert!(docs::export_doc_copy(name, &over, Some("crlf"), Some(true)).is_err());
    assert_eq!(docs::read_doc(name).unwrap().content, exact);
    save("short", v.version.as_deref()).unwrap();
    let copy = dir.path().join("copy.md");
    docs::export_doc_copy(copy.to_str().unwrap(), &over, Some("crlf"), Some(true)).unwrap();
    assert_eq!(
        fs::read_to_string(copy).unwrap(),
        format!("\u{feff}{}", over.replace('\n', "\r\n"))
    );
}

#[test]
fn mixed_endings_survive_edit_and_append() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mixed.md");
    fs::write(&path, "\u{feff}a\nb\r\nc\n").unwrap();
    let name = path.to_str().unwrap();
    let original = docs::read_doc(name).unwrap();
    assert_eq!(original.line_ending, "mixed");
    assert_eq!(original.content, "a\nb\nc\n");
    docs::write_doc(
        name,
        "a\nB\nc\nd\n",
        Some(&original.line_ending),
        Some(original.has_bom),
        Some(&original.version),
        &[],
    )
    .unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), "\u{feff}a\nB\r\nc\nd\n");
}
