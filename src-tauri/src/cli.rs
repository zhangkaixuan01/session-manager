//! Keep provider detection and non-interactive CLI launch in sync. Never
//! resolve a program relative to a remotely selected working directory.
use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
};

fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();

    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".claude").join("local"));
        dirs.push(home.join(".npm-global").join("bin"));
        dirs.push(home.join(".bun").join("bin"));
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
        dirs.push(home.join(".asdf").join("shims"));
        dirs.push(home.join(".local").join("share").join("mise").join("shims"));
        dirs.push(home.join(".local").join("share").join("pnpm"));
        dirs.push(
            home.join(".local")
                .join("share")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin"),
        );
        #[cfg(target_os = "windows")]
        {
            if let Some(appdata) = std::env::var_os("APPDATA") {
                let ad = PathBuf::from(appdata);
                dirs.push(ad.join("npm"));
                dirs.push(ad.join("fnm").join("aliases").join("default"));
            }
            if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
                let la = PathBuf::from(local_appdata);
                dirs.push(la.join("pnpm"));
                dirs.push(la.join("fnm").join("aliases").join("default"));
                dirs.push(la.join("Programs").join("claude"));
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            dirs.push(PathBuf::from("/opt/homebrew/bin"));
            dirs.push(PathBuf::from("/usr/local/bin"));
            dirs.push(home.join("Library").join("pnpm"));
            dirs.push(
                home.join("Library")
                    .join("Application Support")
                    .join("fnm")
                    .join("aliases")
                    .join("default")
                    .join("bin"),
            );
            let nvm_versions = home.join(".nvm").join("versions").join("node");
            if let Ok(entries) = nvm_versions.read_dir() {
                for entry in entries.flatten() {
                    let bin = entry.path().join("bin");
                    if bin.is_dir() {
                        dirs.push(bin);
                    }
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        // The desktop applications also ship a CLI, outside Finder's PATH.
        for root in [
            Some(PathBuf::from("/Applications")),
            dirs::home_dir().map(|d| d.join("Applications")),
        ]
        .into_iter()
        .flatten()
        {
            dirs.push(root.join("ChatGPT.app/Contents/Resources/codex-cli/bin"));
            dirs.push(root.join("Codex.app/Contents/Resources"));
        }
    }
    dirs
}

fn executable(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    meta.is_file()
}

pub(crate) fn find(cmd: &str) -> Option<PathBuf> {
    find_in(cmd, search_dirs())
}

fn find_in(cmd: &str, dirs: Vec<PathBuf>) -> Option<PathBuf> {
    #[cfg(windows)]
    const EXTS: &[&str] = &[".exe", ".cmd", ".bat", ".ps1"];
    #[cfg(not(windows))]
    const EXTS: &[&str] = &[""];
    dirs.into_iter()
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| EXTS.iter().map(move |ext| dir.join(format!("{cmd}{ext}"))))
        .find(|path| executable(path))
}

// npm shims may require a separate Node installation outside the GUI PATH.
// Keep inherited absolute locations and never add the selected project itself.
pub(crate) fn runtime_path(exe: &Path) -> Option<OsString> {
    let mut dirs = vec![exe.parent()?.to_path_buf()];
    if let Some(node) = find("node") {
        if let Some(parent) = node.parent() {
            if parent != dirs[0] {
                dirs.push(parent.to_path_buf());
            }
        }
    }
    if let Some(path) = env::var_os("PATH") {
        dirs.extend(env::split_paths(&path).filter(|p| p.is_absolute()));
    }
    env::join_paths(dirs).ok()
}

// Inspect local install metadata only. Never run arbitrary --version commands
// during app startup, and never treat the reported version as authorization.
pub(crate) fn installed_version(cmd: &str, path: &Path) -> Option<String> {
    fn version(raw: &str) -> Option<String> {
        let parts = raw.split('.').collect::<Vec<_>>();
        (parts.len() == 3
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.len() <= 8 && p.bytes().all(|b| b.is_ascii_digit())))
        .then(|| raw.to_owned())
    }
    let package = match cmd {
        "claude" => "@anthropic-ai/claude-code",
        "codex" => "@openai/codex",
        "gemini" => "@google/gemini-cli",
        _ => return None,
    };
    let exe = path.canonicalize().ok()?;
    let dir = exe.parent()?;
    if cmd == "claude" && dir.ends_with("claude/versions") {
        return version(exe.file_name()?.to_str()?);
    }
    let manifest = if dir.ends_with(package) {
        dir.join("package.json")
    } else if let Some(root) = dir.parent().filter(|p| p.ends_with(package)) {
        root.join("package.json")
    } else if cfg!(windows) && matches!(exe.extension()?.to_str()?, "cmd" | "bat" | "ps1") {
        dir.join("node_modules").join(package).join("package.json")
    } else {
        return None;
    };
    let meta = manifest.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 128 * 1024 {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&std::fs::read(manifest).ok()?).ok()?;
    if data["name"].as_str() != Some(package) {
        return None;
    }
    version(data["version"].as_str()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn detection_handles_spaces_and_all_three_engines() {
        let t = tempfile::tempdir().unwrap();
        let bin = t.path().join("CLI user's bin");
        fs::create_dir(&bin).unwrap();
        for name in ["claude", "codex", "gemini"] {
            let file = if cfg!(windows) {
                format!("{name}.cmd")
            } else {
                name.to_owned()
            };
            let exe = bin.join(file);
            fs::write(&exe, "").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&exe, fs::Permissions::from_mode(0o600)).unwrap();
                assert!(find_in(name, vec![bin.clone()]).is_none());
                fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
            }
            assert_eq!(
                find_in(name, vec![PathBuf::from("."), bin.clone()]),
                Some(exe.clone())
            );
            let path = runtime_path(&exe).unwrap();
            assert_eq!(env::split_paths(&path).next().unwrap(), bin);
            assert!(env::split_paths(&path).all(|p| p.is_absolute()));
        }
    }

    #[test]
    fn metadata_matches_the_installed_provider() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join("node_modules/@openai/codex");
        fs::create_dir_all(root.join("bin")).unwrap();
        let exe = root.join("bin/codex.js");
        fs::write(&exe, "test").unwrap();
        let manifest = root.join("package.json");
        fs::write(&manifest, r#"{"name":"@openai/codex","version":"0.180.0"}"#).unwrap();
        assert_eq!(installed_version("codex", &exe).as_deref(), Some("0.180.0"));
        assert_eq!(installed_version("gemini", &exe), None);
        fs::write(&manifest, r#"{"name":"other","version":"1.0.0"}"#).unwrap();
        assert_eq!(installed_version("codex", &exe), None);
        fs::write(
            &manifest,
            r#"{"name":"@openai/codex","version":"untrusted text"}"#,
        )
        .unwrap();
        assert_eq!(installed_version("codex", &exe), None);
    }
}
