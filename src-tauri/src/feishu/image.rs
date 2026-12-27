//! Only resources from accepted owner DMs can be fetched. IPC gets an opaque
//! handle and cannot supply a URL, message ID, resource key, path or image data.
use super::{inbound::valid_message_id, Bot, Bridge};
use crate::{model::Result, pty::agent::InlineImage};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Write},
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::State;
use tempfile::TempPath;
use tokio::sync::{OnceCell, Semaphore};

const TTL: Duration = Duration::from_secs(15 * 60);
const TEMP_PREFIX: &str = "sm-feishu-";
const RANDOM_CHARS: usize = 24;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_EDGE: u32 = 8192;
const MAX_PIXELS: u64 = 16_000_000;
const EXPIRED: &str = "[image]图片已过期，请重新发送。";
const FAILED: &str = "[image-retry]图片下载失败，请检查网络或重新发送。";
const SCOPE: &str =
    "[image]请为机器人开通「获取单聊、群组消息」权限（im:message:readonly）并发布应用版本。";
const LARGE: &str = "[image]图片过大，请压缩到 8 MB 以内再发。";
const SIZE: &str = "[image]图片尺寸过大，请缩小到 1600 万像素以内，最长边不超过 8192。";
const FORMAT: &str = "[image]无法读取图片，请发送完整的 PNG 或 JPEG 图片。";
const TEMP: &str = "[image]无法保存临时图片，请检查本机磁盘空间和权限。";
const SIMPLE: &str = "请只发一张图片，可附一段纯文字。";
static DOWNLOADS: Semaphore = Semaphore::const_new(2);

#[derive(Default)]
pub(super) struct Images(HashMap<String, Arc<Source>>);

struct Source {
    message: String,
    key: String,
    received: Instant,
    // Only ordinary terminals need a file. A reconnect drops the entire gate.
    file: OnceCell<TempPath>,
}

fn parse(message: &Value) -> Option<(String, String)> {
    let body: Value = serde_json::from_str(message["content"].as_str()?).ok()?;
    if message["message_type"] == "image" {
        return Some((body["image_key"].as_str()?.into(), String::new()));
    }
    // Reject the entire post if an attachment or a rich element would be
    // dropped. Never execute the surviving caption alone as a command.
    let mut caption = body["title"].as_str().unwrap_or_default().to_string();
    let mut key = None;
    for line in body["content"].as_array()? {
        let mut row = String::new();
        for item in line.as_array()? {
            match item["tag"].as_str()? {
                "text" => row.push_str(item["text"].as_str()?),
                "img" if key.is_none() => key = Some(item["image_key"].as_str()?),
                _ => return None,
            }
        }
        if !row.is_empty() {
            if !caption.is_empty() {
                caption.push('\n');
            }
            caption.push_str(&row);
        }
    }
    Some((key?.into(), caption.trim().into()))
}

impl Images {
    pub(super) fn register(&mut self, id: &str, message: &Value) -> Value {
        let Some((key, text)) = parse(message) else {
            return json!({"kind":"unsupported","text":SIMPLE});
        };
        if !valid_message_id(id)
            || !key.starts_with("img_")
            || !(5..=256).contains(&key.len())
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return json!({"kind":"unsupported","text":"无法识别图片，请重新发送。"});
        }
        self.0
            .retain(|_, s| s.received.elapsed() < TTL || s.file.initialized());
        if self.0.len() >= 32 {
            return json!({"kind":"unsupported","text":"最近图片较多，请稍后再试。"});
        }
        let handle = uuid::Uuid::new_v4().simple().to_string();
        self.0.insert(
            handle.clone(),
            Arc::new(Source {
                message: id.into(),
                key,
                received: Instant::now(),
                file: OnceCell::new(),
            }),
        );
        let mut event = json!({
            "kind":"image",
            "imageId":handle,
            "expiresAt":chrono::Utc::now().timestamp_millis() + TTL.as_millis() as i64
        });
        if !text.is_empty() {
            event["text"] = json!(text);
        }
        event
    }

    fn get(&self, handle: &str) -> Result<Arc<Source>> {
        self.0
            .get(handle)
            .filter(|s| s.received.elapsed() < TTL)
            .cloned()
            .ok_or_else(|| EXPIRED.into())
    }
}

fn source(bot: &Bot, id: &str) -> Result<Arc<Source>> {
    if bot.settings.projects.is_empty() {
        return Err("[image]请先在本机授权项目目录。".into());
    }
    bot.owner()?;
    bot.gate.lock().map_err(|_| EXPIRED)?.images.get(id)
}

async fn read(mut response: reqwest::Response) -> Result<Vec<u8>> {
    let status = response.status();
    if response
        .content_length()
        .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return Err(LARGE.into());
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILED)? {
        if chunk.len() > MAX_BYTES - data.len() {
            return Err(LARGE.into());
        }
        data.extend_from_slice(&chunk);
    }
    if !status.is_success() || data.first() == Some(&b'{') {
        // No server-provided URLs, file names, IDs or error details reach chat.
        let code = serde_json::from_slice::<Value>(&data)
            .ok()
            .and_then(|v| v["code"].as_i64());
        return Err(match code {
            Some(99991672 | 99991679 | 234019) => SCOPE,
            Some(234037) => LARGE,
            Some(234038) => "[image]飞书禁止下载这条保密消息中的图片。",
            _ if status == reqwest::StatusCode::FORBIDDEN => SCOPE,
            _ => FAILED,
        }
        .into());
    }
    Ok(data)
}

struct Photo {
    format: ImageFormat,
    bytes: Vec<u8>,
}

fn dimensions(width: u32, height: u32) -> Result<()> {
    if width == 0
        || height == 0
        || width > MAX_EDGE
        || height > MAX_EDGE
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err(SIZE.into());
    }
    Ok(())
}

fn normalize(data: Vec<u8>) -> Result<Photo> {
    let format = image::guess_format(&data).map_err(|_| FORMAT)?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg) {
        return Err(FORMAT.into());
    }
    let mut reader = ImageReader::with_format(Cursor::new(data), format);
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(64 * 1024 * 1024);
    limits.max_image_height = Some(MAX_EDGE);
    limits.max_image_width = Some(MAX_EDGE);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|error| match error {
        image::ImageError::Limits(_) => SIZE,
        _ => FORMAT,
    })?;
    let (width, height) = decoder.dimensions();
    dimensions(width, height)?;
    if decoder.total_bytes() > 64 * 1024 * 1024 {
        return Err(SIZE.into());
    }
    // Never forward metadata, appended payloads or a spoofed file extension.
    let orientation = decoder.orientation().map_err(|_| FORMAT)?;
    let mut pixels = DynamicImage::from_decoder(decoder).map_err(|_| FORMAT)?;
    pixels.apply_orientation(orientation);
    let mut bytes = Vec::new();
    if format == ImageFormat::Jpeg {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 90)
            .encode_image(&pixels)
            .map_err(|_| FORMAT)?;
    } else {
        pixels
            .write_to(&mut Cursor::new(&mut bytes), format)
            .map_err(|_| FORMAT)?;
    }
    if bytes.len() > MAX_BYTES {
        return Err(LARGE.into());
    }
    Ok(Photo { format, bytes })
}

impl Photo {
    fn save(self) -> Result<TempPath> {
        let suffix = if self.format == ImageFormat::Jpeg {
            ".jpg"
        } else {
            ".png"
        };
        let directory = std::env::temp_dir();
        // Native Windows paths are already absolute. canonicalize() would
        // return an extended-length prefix some CLI path parsers can't read.
        #[cfg(not(windows))]
        let directory = directory.canonicalize().map_err(|_| TEMP)?;
        let mut file = tempfile::Builder::new()
            .prefix(TEMP_PREFIX)
            .suffix(suffix)
            .rand_bytes(RANDOM_CHARS)
            .tempfile_in(directory)
            .map_err(|_| TEMP)?;
        file.write_all(&self.bytes).map_err(|_| TEMP)?;
        Ok(file.into_temp_path())
    }

    fn inline(self) -> Result<InlineImage> {
        Ok(InlineImage {
            mime: self.format.to_mime_type(),
            data: STANDARD.encode(self.bytes),
        })
    }
}

// Recover after a forced quit, without following links or touching other
// temporary files. The normal path uses TempPath on expiry or disconnect.
pub(crate) fn cleanup_stale(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(random) = name
            .to_str()
            .and_then(|s| s.strip_prefix(TEMP_PREFIX))
            .and_then(|s| s.strip_suffix(".png").or_else(|| s.strip_suffix(".jpg")))
        else {
            continue;
        };
        if random.len() != RANDOM_CHARS || !random.bytes().all(|b| b.is_ascii_alphanumeric()) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_file()
            && metadata
                .modified()
                .is_ok_and(|m| m.elapsed().is_ok_and(|age| age >= TTL))
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

// Explicitly release files on shutdown even on platforms where Tauri exits
// without running every state destructor.
pub(crate) fn cleanup(bridge: &Bridge) {
    if let Ok(slot) = bridge.connection.lock() {
        if let Some(connection) = slot.as_ref() {
            if let Ok(mut gate) = connection.api.gate.lock() {
                gate.images.0.clear();
            }
        }
    }
}

async fn download<T: Send + 'static>(
    state: &Bridge,
    bot: &Arc<Bot>,
    source: &Source,
    prepare: fn(Photo) -> Result<T>,
) -> Result<T> {
    let _permit = DOWNLOADS
        .try_acquire()
        .map_err(|_| "[image-retry]正在处理其他图片，请稍后重试。")?;
    let token = bot
        .access_token()
        .await
        .map_err(|_| "[image]飞书授权失败，请检查应用凭证和网络。")?;
    // Bot::http also rejects redirects and applies an overall request timeout.
    let url = format!(
        "https://open.feishu.cn/open-apis/im/v1/messages/{}/resources/{}?type=image",
        source.message, source.key,
    );
    let response = bot
        .http
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| FAILED)?;
    let bytes = read(response).await?;
    let result = tauri::async_runtime::spawn_blocking(move || normalize(bytes).and_then(prepare))
        .await
        .map_err(|_| FORMAT)??;
    if source.received.elapsed() >= TTL
        || !state
            .active(&bot.link)
            .is_ok_and(|current| Arc::ptr_eq(&current, bot))
    {
        return Err(EXPIRED.into());
    }
    Ok(result)
}

pub(super) async fn inline(state: &Bridge, bot: &Arc<Bot>, id: &str) -> Result<InlineImage> {
    let source = source(bot, id)?;
    download(state, bot, &source, Photo::inline).await
}

#[tauri::command]
pub async fn feishu_image(
    state: State<'_, Bridge>,
    link: String,
    image_id: String,
) -> Result<String> {
    let bot = state.active(&link)?;
    let source = source(&bot, &image_id)?;
    let path = source
        .file
        .get_or_try_init(|| async {
            let path = download(&state, &bot, &source, Photo::save).await?;
            // Hold a weak reference so disconnect immediately releases temp files.
            let weak = Arc::downgrade(&bot);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(TTL).await;
                if let Some(bot) = weak.upgrade() {
                    if let Ok(mut gate) = bot.gate.lock() {
                        gate.images.0.remove(&image_id);
                    }
                }
            });
            Ok::<_, String>(path)
        })
        .await?;
    path.to_str()
        .filter(|s| path.is_absolute() && !s.chars().any(char::is_control))
        .map(str::to_owned)
        .ok_or_else(|| TEMP.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(key: &str) -> Value {
        json!({"message_type":"image","content":json!({"image_key":key}).to_string()})
    }

    #[test]
    fn resource_handles_are_scoped_expiring_and_path_safe() {
        let mut images = Images::default();
        for (id, key) in [
            ("om_../other", "img_123"),
            ("om_msg", "https://example.invalid/a.png"),
            ("om_msg", "img_../other"),
            ("om_msg", "img_key?type=file"),
            ("om_msg", "img_%2Fkey"),
        ] {
            assert_eq!(images.register(id, &image(key))["kind"], "unsupported");
        }
        assert!(images.0.is_empty());
        let event = images.register("om_msg", &image("img_v3_abc-123"));
        assert!(event["expiresAt"].as_i64().unwrap() > chrono::Utc::now().timestamp_millis());
        let id = event["imageId"].as_str().unwrap();
        assert!(Images::default().get(id).is_err());
        assert!(images.get("om_msg").is_err());
        assert_eq!(images.get(id).unwrap().key, "img_v3_abc-123");
        Arc::get_mut(images.0.get_mut(id).unwrap())
            .unwrap()
            .received -= TTL;
        assert!(images.get(id).is_err());
    }

    #[test]
    fn one_image_and_plain_caption_or_reject_the_whole_post() {
        let mut images = Images::default();
        let post = |body: Value| {
            json!({"message_type":"post","content":json!({
            "title": "请看", "content": body
        }).to_string()})
        };
        let text = json!({"tag":"text","text":"这里哪里有问题？"});
        let img = json!({"tag":"img","image_key":"img_v3_abc"});
        let out = images.register("om_msg", &post(json!([[img], [text]])));
        assert_eq!(out["kind"], "image");
        assert_eq!(out["text"], "请看\n这里哪里有问题？");
        for body in [
            json!([[text, img], [img]]),
            json!([[img, {"tag":"a","href":"https://example.invalid"}]]),
            json!([[text]]),
        ] {
            assert_eq!(
                images.register("om_msg", &post(body))["kind"],
                "unsupported"
            );
        }
        assert_eq!(images.0.len(), 1);
    }

    fn pixels(format: ImageFormat, width: u32) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(width, 2)
            .write_to(&mut bytes, format)
            .unwrap();
        bytes.into_inner()
    }

    #[test]
    fn normalizes_real_images_and_strips_trailing_data() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png] {
            let mut bytes = pixels(format, 3);
            bytes.extend_from_slice(b"private trailing bytes");
            let inline = normalize(bytes).unwrap().inline().unwrap();
            assert_eq!(inline.mime, format.to_mime_type());
            let clean = STANDARD.decode(inline.data).unwrap();
            assert!(!clean.ends_with(b"private trailing bytes"));
            let result = image::load_from_memory(&clean).unwrap();
            assert_eq!((result.width(), result.height()), (3, 2));
        }
        assert!(normalize(vec![137, 80, 78, 71, 13, 10, 26, 10]).is_err());
        assert!(normalize(b"<svg>test</svg>".to_vec()).is_err());
        assert!(normalize(pixels(ImageFormat::Png, MAX_EDGE + 1)).is_err());
        assert!(dimensions(4000, 4000).is_ok());
        assert!(dimensions(4001, 4000).is_err());
    }

    #[test]
    fn releasing_the_gate_deletes_private_files() {
        let mut images = Images::default();
        let event = images.register("om_msg", &image("img_v3_test"));
        let id = event["imageId"].as_str().unwrap();
        let tmp = normalize(pixels(ImageFormat::Png, 4))
            .unwrap()
            .save()
            .unwrap();
        let path = tmp.to_path_buf();
        assert!(path.is_absolute() && path.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        images.get(id).unwrap().file.set(tmp).unwrap();
        drop(images);
        assert!(!path.exists());
    }

    #[test]
    fn crash_cleanup_only_removes_old_generated_files() {
        let dir = tempfile::tempdir().unwrap();
        let new = dir.path().join("sm-feishu-abcdefghijklmnopqrstuvwx.png");
        let old = new.with_extension("jpg");
        let other = dir.path().join("sm-feishu-photo.png");
        fs::write(&new, b"new").unwrap();
        for path in [&old, &other] {
            fs::File::create(path)
                .unwrap()
                .set_modified(std::time::SystemTime::now() - TTL * 2)
                .unwrap();
        }
        cleanup_stale(dir.path());
        assert!(new.exists() && !old.exists() && other.exists());
    }

    #[tokio::test]
    async fn download_handles_limits_and_api_errors_without_leaking_server_content() {
        let reply = |code: u16, payload: Vec<u8>| {
            reqwest::Response::from(
                hyper::Response::builder()
                    .status(code)
                    .body(payload)
                    .unwrap(),
            )
        };
        let binary = pixels(ImageFormat::Png, 4);
        assert_eq!(read(reply(200, binary.clone())).await.unwrap(), binary);
        assert_eq!(
            read(reply(200, vec![0; MAX_BYTES + 1])).await.unwrap_err(),
            LARGE
        );
        for status in [200, 403, 400] {
            assert_eq!(
                read(reply(
                    status,
                    br#"{"code":99991672,"msg":"private"}"#.to_vec()
                ))
                .await
                .unwrap_err(),
                SCOPE,
            );
        }
        assert_eq!(
            read(reply(302, b"redirect".to_vec())).await.unwrap_err(),
            FAILED
        );
    }
}
