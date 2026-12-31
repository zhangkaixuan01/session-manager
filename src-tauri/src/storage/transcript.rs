//! Read-only history scans. Unlike conversion, a large tool log must not turn a
//! prefix of the file into the apparent end of the conversation.
use crate::model::Result;
use ring::digest::{Context, Digest, SHA256};
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

const ROW_LIMIT: u64 = 32 * 1024 * 1024;
const DECODE_LIMIT: u64 = 4 * 1024 * 1024 * 1024;
const BLOCK: usize = 128 * 1024;

pub(crate) struct Checkpoint {
    bytes: u64,
    digest: Digest,
}

pub(crate) struct TranscriptRows {
    input: Box<dyn BufRead>,
    line: Vec<u8>,
    bytes: u64,
    hash: Option<Context>,
    invalid: usize,
    oversized: usize,
    ended_line: bool,
    pub resumed: bool,
}

impl TranscriptRows {
    pub fn open(
        path: &Path,
        previous: Option<&Checkpoint>,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Self> {
        let mut file = File::open(path).map_err(|e| e.to_string())?;
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        let compressed = path.extension().is_some_and(|v| v == "zst");
        let mut offset = 0;
        let mut hash = Context::new(&SHA256);
        // Length and mtime alone cannot distinguish an append from a rewrite
        // plus an append. Check the entire prefix before reusing links
        // or text. No identifiers, hashes or conversations are saved to disk.
        if let Some(old) = previous.filter(|old| !compressed && old.bytes < len) {
            let mut block = vec![0; BLOCK];
            let mut prefix = (&mut file).take(old.bytes);
            loop {
                check()?;
                let n = prefix.read(&mut block).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                hash.update(&block[..n]);
            }
            if prefix.limit() == 0 && hash.clone().finish().as_ref() == old.digest.as_ref() {
                offset = old.bytes;
            } else {
                hash = Context::new(&SHA256);
                file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
            }
        }
        let input = file.take(len - offset);
        let input: Box<dyn BufRead> = if compressed {
            let mut decoder = zstd::stream::read::Decoder::new(input).map_err(|e| e.to_string())?;
            decoder.window_log_max(27).map_err(|e| e.to_string())?;
            Box::new(BufReader::with_capacity(
                BLOCK,
                decoder.take(DECODE_LIMIT + 1),
            ))
        } else {
            Box::new(BufReader::with_capacity(BLOCK, input))
        };
        Ok(Self {
            input,
            line: Vec::new(),
            bytes: offset,
            hash: (!compressed).then_some(hash),
            invalid: 0,
            oversized: 0,
            ended_line: false,
            resumed: offset > 0,
        })
    }

    pub fn next(&mut self, check: &dyn Fn() -> Result<()>) -> Result<Option<Value>> {
        loop {
            check()?;
            self.line.clear();
            let mut size = 0;
            loop {
                let n = self
                    .input
                    .by_ref()
                    .take(if size == 0 {
                        ROW_LIMIT + 1
                    } else {
                        BLOCK as u64
                    })
                    .read_until(b'\n', &mut self.line)
                    .map_err(|e| e.to_string())?;
                if n == 0 {
                    if size == 0 {
                        return Ok(None);
                    }
                    break;
                }
                self.bytes += n as u64;
                if self.hash.is_none() && self.bytes > DECODE_LIMIT {
                    return Err("压缩会话解压超过 4 GiB 安全上限，无法核实最新对话".into());
                }
                if let Some(hash) = &mut self.hash {
                    hash.update(&self.line);
                }
                size += n as u64;
                self.ended_line = self.line.ends_with(b"\n");
                if self.ended_line || size <= ROW_LIMIT {
                    break;
                }
                self.line.clear();
                check()?;
            }
            if size > ROW_LIMIT {
                self.oversized += 1;
            } else if !self.line.iter().all(u8::is_ascii_whitespace) {
                if let Ok(v @ Value::Object(_)) = serde_json::from_slice(&self.line) {
                    return Ok(Some(v));
                }
                self.invalid += 1;
            }
        }
    }

    pub fn warning(&self) -> Option<String> {
        let mut reasons = Vec::new();
        if self.invalid > 0 {
            reasons.push(format!("{} 条记录损坏或尚未写完", self.invalid));
        }
        if self.oversized > 0 {
            reasons.push(format!("{} 条记录超过单条 32 MiB 上限", self.oversized));
        }
        (!reasons.is_empty()).then(|| format!("已跳过{}，内容可能不完整", reasons.join("，")))
    }

    pub fn checkpoint(self) -> Option<Checkpoint> {
        if !self.ended_line || self.invalid + self.oversized > 0 || self.bytes == 0 {
            return None;
        }
        Some(Checkpoint {
            bytes: self.bytes,
            digest: self.hash?.finish(),
        })
    }
}

// A large attachment near the beginning must not make the entire session
// disappear from the picker. Used only when the small header probe fails.
pub(crate) fn display_header(path: &Path) -> Result<Vec<Value>> {
    let mut rows = TranscriptRows::open(path, None, &|| Ok(()))?;
    let mut out = Vec::new();
    while out.len() < 40 {
        let Some(mut v) = rows.next(&|| Ok(()))? else {
            break;
        };
        if let Some(obj) = v.as_object_mut() {
            obj.retain(|k, _| {
                matches!(
                    k.as_str(),
                    "type"
                        | "sessionId"
                        | "timestamp"
                        | "cwd"
                        | "payload"
                        | "customTitle"
                        | "aiTitle"
                        | "summary"
                        | "$set"
                )
            });
            if obj.get("type").is_none_or(|kind| kind != "session_meta") {
                obj.remove("payload");
            }
        }
        out.push(v);
    }
    Ok(out)
}
