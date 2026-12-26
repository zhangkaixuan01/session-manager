//! Keep provider detection and non-interactive CLI launch in sync. Never
//! resolve a program relative to a remotely selected working directory.
use std::path::{Path, PathBuf};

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
    #[cfg(windows)]
    const EXTS: &[&str] = &[".exe", ".cmd", ".bat", ".ps1"];
    #[cfg(not(windows))]
    const EXTS: &[&str] = &[""];
    search_dirs()
        .into_iter()
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| EXTS.iter().map(move |ext| dir.join(format!("{cmd}{ext}"))))
        .find(|path| executable(path))
}
