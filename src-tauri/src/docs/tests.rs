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
