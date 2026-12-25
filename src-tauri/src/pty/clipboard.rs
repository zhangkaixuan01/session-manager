use crate::model::Result;
use std::env;
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};
use uuid::Uuid;

pub fn paste_temp_dir() -> PathBuf {
    env::temp_dir().join("session-manager")
}

pub fn cleanup_old_pastes() {
    let dir = paste_temp_dir();
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(24 * 60 * 60))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    for entry in entries.flatten() {
        let p = entry.path();
        let is_paste_png = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("paste-") && n.ends_with(".png"));
        if !is_paste_png {
            continue;
        }
        if let Ok(st) = entry.metadata() {
            if st.modified().is_ok_and(|m| m < cutoff) {
                let _ = fs::remove_file(p);
            }
        }
    }
}

pub fn save_rgba_png(width: u32, height: u32, rgba: &[u8]) -> Result<String> {
    if width == 0 || height == 0 || rgba.is_empty() {
        return Err("剪贴板中没有有效图像".into());
    }
    let dir = paste_temp_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建临时截图目录：{e}"))?;
    let path = dir.join(format!("paste-{}.png", Uuid::new_v4().simple()));
    let file = File::create(&path).map_err(|e| format!("无法创建临时截图：{e}"))?;
    let writer = BufWriter::new(file);
    let mut encoder = png::Encoder::new(writer, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut png_writer = encoder
        .write_header()
        .map_err(|e| format!("写入 PNG 头失败：{e}"))?;
    png_writer
        .write_image_data(rgba)
        .map_err(|e| format!("写入 PNG 图像失败：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}
