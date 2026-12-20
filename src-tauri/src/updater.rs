use crate::model::Result;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::{Duration, Instant, SystemTime},
};
use tauri::ipc::Channel;

const MAX_UPDATE_BYTES: u64 = 200 * 1024 * 1024;
const RELEASE_DOWNLOAD_PREFIX: &str =
    "https://github.com/zhangkaixuan01/session-manager/releases/download";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateInstallKind {
    WindowsInstaller,
    WindowsPortable,
    MacosDmg,
    BrowserOnly,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum UpdateProgressEvent {
    #[serde(rename_all = "camelCase")]
    Downloading {
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        percent: Option<u8>,
    },
    Verifying,
    #[serde(rename_all = "camelCase")]
    Ready {
        install_kind: UpdateInstallKind,
        asset_name: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedUpdateInfo {
    pub version: String,
    pub install_kind: UpdateInstallKind,
    pub asset_name: String,
    pub sha256: String,
}

#[derive(Debug, Clone)]
struct VerifiedUpdatePackage {
    version: String,
    install_kind: UpdateInstallKind,
    file_path: PathBuf,
}

#[derive(Default)]
pub struct UpdateManager {
    prepared: Mutex<Option<VerifiedUpdatePackage>>,
}

fn sanitize_semver(raw: &str) -> Result<String> {
    let clean = raw.trim().trim_start_matches('v');
    let parsed = semver::Version::parse(clean).map_err(|e| format!("无效的目标版本号：{e}"))?;
    Ok(parsed.to_string())
}

pub fn detect_install_kind() -> UpdateInstallKind {
    #[cfg(target_os = "macos")]
    {
        if env::consts::ARCH == "aarch64" {
            UpdateInstallKind::MacosDmg
        } else {
            UpdateInstallKind::BrowserOnly
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(exe) = env::current_exe() {
            if let Some(dir) = exe.parent() {
                if dir.join("uninstall.exe").is_file() {
                    return UpdateInstallKind::WindowsInstaller;
                }
                if is_dir_writable(dir) {
                    return UpdateInstallKind::WindowsPortable;
                }
            }
        }
        UpdateInstallKind::WindowsInstaller
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        UpdateInstallKind::BrowserOnly
    }
}

#[cfg(target_os = "windows")]
fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".sm-write-probe-{}", std::process::id()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn expected_asset_name(version: &str, kind: UpdateInstallKind) -> Option<String> {
    match kind {
        UpdateInstallKind::WindowsInstaller => Some(format!("session-manager-{version}-x64.exe")),
        UpdateInstallKind::WindowsPortable => {
            Some(format!("session-manager-portable-{version}.exe"))
        }
        UpdateInstallKind::MacosDmg => Some(format!("Session.Manager_{version}_aarch64.dmg")),
        UpdateInstallKind::BrowserOnly => None,
    }
}

pub fn parse_sha256_for_asset(sums_text: &str, target_asset: &str) -> Option<String> {
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*');
        if name == target_asset && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn updates_temp_dir() -> PathBuf {
    env::temp_dir().join("session-manager").join("updates")
}

pub fn cleanup_old_updates() {
    let dir = updates_temp_dir();
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(24 * 60 * 60))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    for entry in entries.flatten() {
        let p = entry.path();
        let is_part = p.extension().is_some_and(|e| e == "part");
        let is_expired = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .is_some_and(|m| m < cutoff);
        if is_part || is_expired {
            let _ = fs::remove_file(p);
        }
    }
}

impl UpdateManager {
    pub async fn download_and_verify(
        &self,
        raw_version: &str,
        current_version: &str,
        on_progress: Channel<UpdateProgressEvent>,
    ) -> Result<PreparedUpdateInfo> {
        let version = sanitize_semver(raw_version)?;
        let install_kind = detect_install_kind();
        let asset_name = expected_asset_name(&version, install_kind)
            .ok_or("当前系统架构暂不支持内置一键下载，请点击下方链接前往发布页下载")?;

        let sums_url = format!("{RELEASE_DOWNLOAD_PREFIX}/v{version}/SHA256SUMS.txt");
        let asset_url = format!("{RELEASE_DOWNLOAD_PREFIX}/v{version}/{asset_name}");
        if !crate::release_url(&sums_url) || !crate::release_url(&asset_url) {
            return Err("更新下载地址校验未通过".into());
        }

        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(300))
            .user_agent(format!("session-manager/{current_version}"))
            .build()
            .map_err(|e| format!("初始化下载客户端失败：{e}"))?;

        // 1. Fetch official SHA256SUMS.txt first so we never execute an unverified binary
        let sums_resp = client
            .get(&sums_url)
            .send()
            .await
            .map_err(|e| format!("获取更新校验文件失败：{e}"))?;
        if !sums_resp.status().is_success() {
            return Err(format!(
                "获取 SHA256SUMS.txt 失败（HTTP {}），请稍后重试",
                sums_resp.status()
            ));
        }
        let sums_body = sums_resp
            .text()
            .await
            .map_err(|e| format!("读取校验文件失败：{e}"))?;
        let expected_sha256 = parse_sha256_for_asset(&sums_body, &asset_name)
            .ok_or_else(|| format!("校验文件中未找到 {asset_name} 的记录"))?;

        // 2. If already downloaded & matches expected SHA-256 in temp dir, reuse immediately!
        let dir = updates_temp_dir();
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建更新缓存目录：{e}"))?;
        let final_path = dir.join(&asset_name);
        if final_path.is_file() {
            if let Ok(existing_hash) = hash_file_sha256(&final_path) {
                if existing_hash == expected_sha256 {
                    let _ = on_progress.send(UpdateProgressEvent::Ready {
                        install_kind,
                        asset_name: asset_name.clone(),
                    });
                    self.store_prepared(VerifiedUpdatePackage {
                        version: version.clone(),
                        install_kind,
                        file_path: final_path,
                    });
                    return Ok(PreparedUpdateInfo {
                        version,
                        install_kind,
                        asset_name,
                        sha256: expected_sha256,
                    });
                }
            }
            let _ = fs::remove_file(&final_path);
        }

        // 3. Stream download to `.part` file while hashing on the fly
        let mut resp = client
            .get(&asset_url)
            .send()
            .await
            .map_err(|e| format!("下载更新包失败：{e}"))?;
        if !resp.status().is_success() {
            return Err(format!("下载更新包返回 HTTP {}", resp.status()));
        }
        let total_bytes = resp.content_length().filter(|&n| n > 0);
        if total_bytes.is_some_and(|n| n > MAX_UPDATE_BYTES) {
            return Err("更新包体积异常超出安全上限".into());
        }

        let part_path = dir.join(format!("{asset_name}.part"));
        let mut out_file =
            File::create(&part_path).map_err(|e| format!("创建临时更新文件失败：{e}"))?;
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now();

        let _ = on_progress.send(UpdateProgressEvent::Downloading {
            downloaded_bytes: 0,
            total_bytes,
            percent: Some(0),
        });

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("下载连接中断：{e}"))?
        {
            downloaded += chunk.len() as u64;
            if downloaded > MAX_UPDATE_BYTES {
                drop(out_file);
                let _ = fs::remove_file(&part_path);
                return Err("更新包体积超出安全上限，已中止下载".into());
            }
            hasher.update(&chunk);
            if let Err(e) = out_file.write_all(&chunk) {
                drop(out_file);
                let _ = fs::remove_file(&part_path);
                return Err(format!("写入更新文件失败：{e}"));
            }
            if last_emit.elapsed() >= Duration::from_millis(55) {
                last_emit = Instant::now();
                let percent =
                    total_bytes.map(|tot| ((downloaded.saturating_mul(100)) / tot).min(100) as u8);
                let _ = on_progress.send(UpdateProgressEvent::Downloading {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent,
                });
            }
        }

        let _ = out_file.sync_all();
        drop(out_file);

        let _ = on_progress.send(UpdateProgressEvent::Verifying);
        let actual_sha256 = hex_lower(&hasher.finalize());
        if actual_sha256 != expected_sha256 {
            let _ = fs::remove_file(&part_path);
            return Err("安装包 SHA-256 完整性校验未通过，已自动清理损坏文件，请重试".into());
        }

        if fs::rename(&part_path, &final_path).is_err() {
            fs::copy(&part_path, &final_path).map_err(|e| format!("保存更新包失败：{e}"))?;
            let _ = fs::remove_file(&part_path);
        }

        let _ = on_progress.send(UpdateProgressEvent::Ready {
            install_kind,
            asset_name: asset_name.clone(),
        });

        self.store_prepared(VerifiedUpdatePackage {
            version: version.clone(),
            install_kind,
            file_path: final_path,
        });

        Ok(PreparedUpdateInfo {
            version,
            install_kind,
            asset_name,
            sha256: expected_sha256,
        })
    }

    fn store_prepared(&self, pkg: VerifiedUpdatePackage) {
        if let Ok(mut guard) = self.prepared.lock() {
            *guard = Some(pkg);
        }
    }

    /// Launch installer / self-replace portable binary / mount macOS DMG.
    /// Returns `true` if the running app should immediately terminate so installation can proceed.
    pub fn launch_prepared_install(&self, expected_version: &str) -> Result<bool> {
        let version = sanitize_semver(expected_version)?;
        let pkg = {
            let guard = self.prepared.lock().map_err(|_| "更新状态锁异常")?;
            guard.clone().ok_or("尚未准备好更新安装包，请先下载更新")?
        };
        if pkg.version != version || !pkg.file_path.is_file() {
            return Err("更新安装包缓存已失效，请重新点击下载".into());
        }

        match pkg.install_kind {
            UpdateInstallKind::MacosDmg => {
                Command::new("open")
                    .arg(&pkg.file_path)
                    .spawn()
                    .map_err(|e| format!("打开 DMG 镜像失败：{e}"))?;
                Ok(false)
            }
            UpdateInstallKind::WindowsInstaller => {
                spawn_windows_post_exit_installer(&pkg.file_path)?;
                Ok(true)
            }
            UpdateInstallKind::WindowsPortable => {
                let current_exe =
                    env::current_exe().map_err(|e| format!("无法定位当前程序路径：{e}"))?;
                spawn_windows_post_exit_portable_replace(&pkg.file_path, &current_exe)?;
                Ok(true)
            }
            UpdateInstallKind::BrowserOnly => Err("当前平台请通过浏览器手动下载安装包".into()),
        }
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn hash_file_sha256(path: &Path) -> Result<String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut f, &mut hasher).map_err(|e| e.to_string())?;
    Ok(hex_lower(&hasher.finalize()))
}

#[cfg(target_os = "windows")]
fn spawn_windows_post_exit_installer(installer_path: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let pid = std::process::id().to_string();
    let script = "try { Wait-Process -Id ([int]$env:SM_OLD_PID) -Timeout 15 -ErrorAction SilentlyContinue } catch {}; Start-Process -FilePath $env:SM_INSTALLER";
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
fn spawn_windows_post_exit_installer(_installer_path: &Path) -> Result<()> {
    Err("仅支持 Windows 平台".into())
}

#[cfg(target_os = "windows")]
fn spawn_windows_post_exit_portable_replace(new_exe: &Path, dst_exe: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let pid = std::process::id().to_string();
    // Use Copy-Item -Force + Remove-Item instead of Move-Item so cross-volume updates (e.g. %TEMP% on C: -> portable exe on D:) succeed reliably in PowerShell 5.1.
    let script = "try { Wait-Process -Id ([int]$env:SM_OLD_PID) -Timeout 15 -ErrorAction SilentlyContinue } catch {}; $ok = $false; for ($i = 0; $i -lt 24; $i++) { try { Copy-Item -LiteralPath $env:SM_SRC -Destination $env:SM_DST -Force -ErrorAction Stop; $ok = $true; break } catch { Start-Sleep -Milliseconds 250 } }; if ($ok) { Remove-Item -LiteralPath $env:SM_SRC -Force -ErrorAction SilentlyContinue }; Start-Process -FilePath $env:SM_DST";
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
        .env("SM_SRC", new_exe.as_os_str())
        .env("SM_DST", dst_exe.as_os_str())
        .spawn()
        .map_err(|e| format!("启动便携版替换脚本失败：{e}"))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn spawn_windows_post_exit_portable_replace(_new_exe: &Path, _dst_exe: &Path) -> Result<()> {
    Err("仅支持 Windows 平台".into())
}

#[cfg(test)]
mod tests {
    use super::{expected_asset_name, parse_sha256_for_asset, sanitize_semver, UpdateInstallKind};

    #[test]
    fn parse_sha256sums_and_asset_names_accurately() {
        let ver = sanitize_semver("v0.3.2").unwrap();
        assert_eq!(ver, "0.3.2");
        assert!(sanitize_semver("../0.3.2").is_err());

        let win_inst = expected_asset_name(&ver, UpdateInstallKind::WindowsInstaller).unwrap();
        let win_port = expected_asset_name(&ver, UpdateInstallKind::WindowsPortable).unwrap();
        let mac_dmg = expected_asset_name(&ver, UpdateInstallKind::MacosDmg).unwrap();
        assert_eq!(win_inst, "session-manager-0.3.2-x64.exe");
        assert_eq!(win_port, "session-manager-portable-0.3.2.exe");
        assert_eq!(mac_dmg, "Session.Manager_0.3.2_aarch64.dmg");

        let sums = "\
471e51d1d961ef11eeb6d77ad5a0e23e6c37812015a3164cb962135e71fb9719  session-manager-0.3.2-x64.exe
58fcbfebb6dbb5f507e78be4f30b3541950092c0b624076f53fd53200b101bde  session-manager-portable-0.3.2.exe
0128fd26827c409b3d278dbeb3880d6403d7fef627942406ce66544e7384c603 *Session.Manager_0.3.2_aarch64.dmg
";
        assert_eq!(
            parse_sha256_for_asset(sums, &win_inst).as_deref(),
            Some("471e51d1d961ef11eeb6d77ad5a0e23e6c37812015a3164cb962135e71fb9719")
        );
        assert_eq!(
            parse_sha256_for_asset(sums, &mac_dmg).as_deref(),
            Some("0128fd26827c409b3d278dbeb3880d6403d7fef627942406ce66544e7384c603")
        );
        assert!(parse_sha256_for_asset(sums, "missing.exe").is_none());
    }
}
