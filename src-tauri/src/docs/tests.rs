use super::{list_project_docs, read_doc, resolve_doc_links, stat_doc, write_doc};
use std::fs;
#[test]
fn read_and_write_doc_preserves_line_endings_bom_and_rejects_binary() {
    let dir = tempfile::tempdir().unwrap();
    let crlf_file = dir.path().join("notes.md");
    fs::write(&crlf_file, "\u{feff}# 标题\r\n第一行\r\n").unwrap();

    let loaded = read_doc(&crlf_file.to_string_lossy()).unwrap();
    assert_eq!(loaded.line_ending, "crlf");
    assert!(loaded.has_bom);
    assert_eq!(loaded.content, "# 标题\n第一行\n");
    assert!(!loaded.read_only);

    let st = write_doc(
        &crlf_file.to_string_lossy(),
        "# 标题\n第二行\n",
        Some(&loaded.line_ending),
        Some(loaded.has_bom),
        Some(&loaded.version),
        &[],
    )
    .unwrap();
    assert!(st.exists);
    let raw_bytes = fs::read(&crlf_file).unwrap();
    assert_eq!(raw_bytes, "\u{feff}# 标题\r\n第二行\r\n".as_bytes());

    let stat_after = stat_doc(&crlf_file.to_string_lossy()).unwrap();
    assert!(stat_after.exists);
    assert_eq!(stat_after.size_bytes, raw_bytes.len() as u64);

    let bin_file = dir.path().join("image.png");
    fs::write(&bin_file, [0x89, b'P', b'N', b'G', 0x00, 0x01]).unwrap();
    let err = read_doc(&bin_file.to_string_lossy()).unwrap_err();
    assert!(err.contains("二进制"));
}

#[test]
fn non_utf8_file_opens_read_only_without_error() {
    let dir = tempfile::tempdir().unwrap();
    let gbk_like = dir.path().join("legacy.txt");
    fs::write(&gbk_like, [0xc4, 0xe3, 0xba, 0xc3, b'\n']).unwrap();

    let loaded = read_doc(&gbk_like.to_string_lossy()).unwrap();
    assert!(loaded.read_only);
    assert!(loaded
        .read_only_reason
        .as_deref()
        .unwrap_or("")
        .contains("非 UTF-8"));
}

#[test]
fn list_project_docs_prioritizes_agent_and_readme_and_skips_all_lockfiles() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("package.json"), "{}").unwrap();
    fs::write(dir.path().join("package-lock.json"), "{}").unwrap();
    fs::write(dir.path().join("Cargo.lock"), "# lock").unwrap();
    fs::write(dir.path().join("yarn.lock"), "# lock").unwrap();
    fs::write(dir.path().join("README.md"), "# Demo").unwrap();
    fs::write(dir.path().join("CLAUDE.md"), "# Guide").unwrap();
    fs::create_dir_all(dir.path().join("docs")).unwrap();
    fs::write(dir.path().join("docs").join("arch.md"), "# Arch").unwrap();

    let docs = list_project_docs(&dir.path().to_string_lossy()).unwrap();
    let names: Vec<&str> = docs.iter().map(|d| d.rel_name.as_str()).collect();
    assert_eq!(names.first().copied(), Some("CLAUDE.md"));
    assert_eq!(names.get(1).copied(), Some("README.md"));
    assert!(names.contains(&"docs/arch.md"));
    assert!(!names.contains(&"package-lock.json"));
    assert!(!names.contains(&"Cargo.lock"));
    assert!(!names.contains(&"yarn.lock"));
}

#[test]
fn resolve_doc_links_strictly_matches_real_text_files_without_false_positives() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("docs")).unwrap();
    let plan = dir.path().join("docs").join("plan.md");
    fs::write(&plan, "# Plan").unwrap();
    let img = dir.path().join("logo.png");
    fs::write(&img, [0x89, b'P', b'N', b'G', 0x00]).unwrap();

    let cwd = dir.path().to_string_lossy().into_owned();
    let candidates = vec![
        "docs/plan.md".to_string(),
        "b/docs/plan.md".to_string(),
        "origin/main".to_string(),
        "v0.5.2".to_string(),
        "https://example.com/docs/plan.md".to_string(),
        "logo.png".to_string(),
    ];
    let resolved = resolve_doc_links(&cwd, &candidates);
    assert!(resolved[0].as_deref().unwrap_or("").ends_with("plan.md"));
    assert_eq!(resolved[0], resolved[1]);
    assert_eq!(resolved[2], None);
    assert_eq!(resolved[3], None);
    assert_eq!(resolved[4], None);
    assert_eq!(resolved[5], None);
}

#[test]
fn nul_in_text_is_rejected_consistently_before_any_write() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes.md");
    let path = file.to_str().unwrap();
    let nul = format!("{}\0abc", "a".repeat(520));
    fs::write(&file, &nul).unwrap();
    assert!(read_doc(path).is_err());
    assert_eq!(resolve_doc_links("", &[path.into()]), [None]);
    fs::write(&file, "original").unwrap();
    let version = read_doc(path).unwrap().version;
    assert!(write_doc(path, &nul, None, None, Some(&version), &[])
        .unwrap_err()
        .contains("第 521 字节是 NUL"));
    assert_eq!(fs::read(&file).unwrap(), b"original");
    let copy = dir.path().join("copy.md");
    assert!(super::export_doc_copy(copy.to_str().unwrap(), &nul, None, None).is_err());
    assert!(!copy.exists());
}

#[test]
fn encoding_marker_is_independent_of_the_first_character() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes.md");
    let path = file.to_str().unwrap();
    for n in 0..3 {
        let before = format!("{}a", "\u{feff}".repeat(n));
        fs::write(&file, &before).unwrap();
        let loaded = read_doc(path).unwrap();
        write_doc(
            path,
            &format!("{}b", loaded.content),
            Some("lf"),
            Some(loaded.has_bom),
            Some(&loaded.version),
            &[],
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), format!("{before}b"));
    }
}

#[test]
fn version_check_detects_preserved_timestamp_and_size() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes.md");
    let path = file.to_str().unwrap();
    fs::write(&file, "abc").unwrap();
    let old = read_doc(path).unwrap();
    let mtime = file.metadata().unwrap().modified().unwrap();
    fs::write(&file, "def").unwrap();
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let poll = stat_doc(path).unwrap();
    assert_eq!(poll.mtime_ms, old.mtime_ms);
    assert_eq!(poll.size_bytes, old.size_bytes);
    assert_eq!(poll.version, None);
    let precise = super::stat_doc_checked(path, true).unwrap();
    assert_eq!(precise.version, Some(read_doc(path).unwrap().version));
    assert_ne!(precise.version, Some(old.version));
}

#[test]
fn hardlink_requires_explicit_consent_and_rechecks_version_after_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes.md");
    let alias = dir.path().join("alias.md");
    let path = file.to_str().unwrap();
    fs::write(&file, "old").unwrap();
    fs::hard_link(&file, &alias).unwrap();
    let version = read_doc(path).unwrap().version;
    assert!(write_doc(path, "new", None, None, Some(&version), &[])
        .unwrap_err()
        .contains("硬链接"));
    assert!(same_file::is_same_file(&file, &alias).unwrap());
    assert!(
        super::write_doc_confirming(path, "new", None, None, Some(&version), &[], || {
            fs::write(&alias, "external").unwrap();
            true
        })
        .is_err()
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), "external");
    let version = read_doc(path).unwrap().version;
    super::write_doc_confirming(path, "new", None, None, Some(&version), &[], || true).unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), "new");
    assert_eq!(fs::read_to_string(&alias).unwrap(), "external");
}

#[test]
fn local_file_uri_decodes_only_the_path() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("试验 My File.md");
    fs::write(&file, "chosen").unwrap();
    let url = tauri::Url::from_file_path(&file).unwrap().to_string();
    let results = resolve_doc_links(
        "",
        &[
            url.clone(),
            url.replace("%20", "%00"),
            url.replace("file:///", "file://remote/"),
        ],
    );
    assert_eq!(
        fs::read_to_string(results[0].as_ref().unwrap()).unwrap(),
        "chosen"
    );
    assert_eq!(&results[1..], &[None, None]);
}

#[cfg(unix)]
#[test]
fn link_parent_is_resolved_by_the_filesystem_and_paths_are_not_trimmed() {
    let dir = tempfile::tempdir().unwrap();
    let app = dir.path().join("app ");
    let src = dir.path().join("src");
    fs::create_dir_all(&app).unwrap();
    fs::create_dir_all(src.join("sub")).unwrap();
    std::os::unix::fs::symlink(src.join("sub"), app.join("link")).unwrap();
    let selected = src.join("notes.md ");
    fs::write(&selected, "correct").unwrap();
    fs::write(src.join("notes.md"), "wrong").unwrap();
    fs::write(app.join("notes.md "), "wrong").unwrap();
    fs::write(app.join("notes.md"), "wrong").unwrap();
    let results = resolve_doc_links(app.to_str().unwrap(), &["link/../notes.md ".into()]);
    let path = results[0].as_ref().unwrap();
    assert_eq!(path, selected.canonicalize().unwrap().to_str().unwrap());
    let loaded = read_doc(path).unwrap();
    assert_eq!(loaded.content, "correct");
    assert_eq!(stat_doc(path).unwrap().size_bytes, 7);
    write_doc(path, "new", None, None, Some(&loaded.version), &[]).unwrap();
    assert_eq!(fs::read_to_string(&selected).unwrap(), "new");
    assert_eq!(fs::read_to_string(src.join("notes.md")).unwrap(), "wrong");
    assert_eq!(fs::read_to_string(app.join("notes.md ")).unwrap(), "wrong");
}
