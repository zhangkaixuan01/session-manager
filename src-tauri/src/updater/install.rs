use crate::model::Result;
use std::{
    env,
    fs::{self, File},
    path::{Path, PathBuf},
};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use {super::receipt, std::process::Command};

#[cfg(target_os = "windows")]
pub(super) fn spawn_windows_post_exit_installer(installer_path: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let pid = std::process::id().to_string();
    // Tauri NSIS：/P 被动模式（仅进度条、无需点击）、/UPDATE 更新模式（不重建快捷方式）、/R 安装完成后自动重启应用
    let script = "try { Wait-Process -Id ([int]$env:SM_OLD_PID) -Timeout 15 -ErrorAction SilentlyContinue } catch {}; Start-Process -FilePath $env:SM_INSTALLER -ArgumentList '/P','/UPDATE','/R'";
    Command::new("powershell.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
        ])
        .env("SM_OLD_PID", pid)
        .env("SM_INSTALLER", installer_path.as_os_str())
        .spawn()
        .map_err(|e| format!("启动安装向导失败：{e}"))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub(super) fn spawn_windows_post_exit_installer(_installer_path: &Path) -> Result<()> {
    Err("仅支持 Windows 平台".into())
}

#[cfg(target_os = "windows")]
pub(super) fn spawn_windows_post_exit_portable_replace(
    new_exe: &Path,
    dst_exe: &Path,
    version: &str,
) -> Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let pid = std::process::id().to_string();
    let script = include_str!("../update-portable.ps1");
    let token = uuid::Uuid::new_v4().to_string();
    Command::new("powershell.exe")
        .env("SM_TOKEN", &token)
        .env("SM_VERSION", version)
        .env("SM_RECEIPT", receipt(&token))
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
        ])
        .env("SM_OLD_PID", pid)
        .env("SM_SRC", new_exe.as_os_str())
        .env("SM_DST", dst_exe.as_os_str())
        .spawn()
        .map_err(|e| format!("启动便携版替换脚本失败：{e}"))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub(super) fn spawn_windows_post_exit_portable_replace(
    _new_exe: &Path,
    _dst_exe: &Path,
    _version: &str,
) -> Result<()> {
    Err("仅支持 Windows 平台".into())
}

/// 当前运行的 `.app` 包路径（`X.app/Contents/MacOS/<bin>`）；开发态裸二进制返回 None
pub fn app_bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    let contents = macos_dir.parent()?;
    let bundle = contents.parent()?;
    let is_bundle = macos_dir.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && bundle.extension()? == "app";
    is_bundle.then(|| bundle.to_path_buf())
}

pub(super) fn current_app_bundle() -> Option<PathBuf> {
    app_bundle_of(&env::current_exe().ok()?)
}

/// 覆盖安装需要对 .app 所在目录有写权限（重命名旧包、写入新包）
pub(super) fn bundle_replaceable(bundle: &Path) -> bool {
    let Some(parent) = bundle.parent() else {
        return false;
    };
    let probe = parent.join(format!(".sm-write-probe-{}", std::process::id()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(target_os = "macos")]
pub(super) fn spawn_macos_post_exit_replace(
    dmg: &Path,
    app_bundle: &Path,
    version: &str,
) -> Result<()> {
    use std::process::Stdio;
    let script = include_str!("../update-mac.sh");
    let token = uuid::Uuid::new_v4().to_string();
    Command::new("/bin/sh")
        .env("SM_TOKEN", &token)
        .env("SM_VERSION", version)
        .env("SM_RECEIPT", receipt(&token))
        .arg("-c")
        .arg(script)
        .env("SM_OLD_PID", std::process::id().to_string())
        .env("SM_DMG", dmg.as_os_str())
        .env("SM_APP", app_bundle.as_os_str())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动 macOS 更新脚本失败：{e}"))?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(super) fn spawn_macos_post_exit_replace(
    _dmg: &Path,
    _app_bundle: &Path,
    _version: &str,
) -> Result<()> {
    Err("仅支持 macOS 平台".into())
}
